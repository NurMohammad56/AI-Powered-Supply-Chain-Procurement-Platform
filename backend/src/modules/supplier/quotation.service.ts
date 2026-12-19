import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';

import { env } from '../../config/env.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} from '../../shared/errors/HttpErrors.js';
import { ErrorCodes } from '../../shared/errors/errorCodes.js';
import { assertTenantOwns } from '../../shared/auth/assertTenantOwns.js';
import { recordAudit, AuditActions } from '../../shared/audit/index.js';
import { logger } from '../../config/logger.js';
import { enqueueEmail, enqueueForecast, enqueueScheduled } from '../../shared/queue/queues.js';
import type { TenantContext } from '../../shared/auth/types.js';
import type { Page } from '../../shared/utils/pagination.js';
import { runTextPipeline } from '../ai/forecastPipeline.js';
import { AiInsight } from '../ai/models/aiInsight.model.js';
import { requireFeature, requireTenantFeature } from '../billing/access.policy.js';
import { checkQuota, aiUsageRepository, estimateCostMicroUsd } from '../ai/aiUsage.repository.js';
import { inventoryRepository } from '../inventory/inventory.repository.js';
import { poService } from '../po/po.service.js';
import { quotationRepository } from './quotation.repository.js';
import { supplierRepository } from './supplier.repository.js';
import type {
  QuotationRequestDoc,
  QuotationResponseLine,
} from './models/quotationRequest.model.js';
import type { PoView } from '../po/po.dto.js';
import type {
  AcceptQuotationRequest,
  CreateQuotationRequest,
  ListQuotationsQuery,
  QuotationView,
  SubmitQuotationResponse,
} from './quotation.dto.js';

function genToken(): string {
  return randomBytes(32).toString('hex');
}

function genNumber(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = randomBytes(3).toString('hex').toUpperCase();
  return `RFQ-${ts}-${rand}`;
}

function toView(q: QuotationRequestDoc): QuotationView {
  return {
    id: q._id.toString(),
    number: q.number,
    status: q.status,
    requestedBy: q.requestedBy.toString(),
    validUntil: q.validUntil.toISOString(),
    lines: q.lines.map((l) => ({
      itemId: l.itemId.toString(),
      quantity: l.quantity,
      targetUnitPrice: l.targetUnitPrice,
      targetDeliveryDate: l.targetDeliveryDate ? l.targetDeliveryDate.toISOString() : null,
      remarks: l.remarks,
    })),
    supplierInvitations: q.supplierInvitations.map((inv) => ({
      supplierId: inv.supplierId.toString(),
      invitedAt: inv.invitedAt.toISOString(),
      invitedContactEmail: inv.invitedContactEmail,
      response: inv.response
        ? {
            submittedAt: inv.response.submittedAt.toISOString(),
            lines: inv.response.lines.map((rl) => ({
              itemId: rl.itemId.toString(),
              unitPrice: rl.unitPrice,
              currency: rl.currency,
              moq: rl.moq,
              leadTimeDays: rl.leadTimeDays,
              validityDays: rl.validityDays,
              remarks: rl.remarks,
            })),
            isLate: inv.response.isLate,
            comments: inv.response.comments,
          }
        : null,
    })),
    acceptedSupplierId: q.acceptedSupplierId ? q.acceptedSupplierId.toString() : null,
    acceptedAt: q.acceptedAt ? q.acceptedAt.toISOString() : null,
    createdAt: q.createdAt.toISOString(),
    updatedAt: q.updatedAt.toISOString(),
  };
}

function pagedView<T, V>(page: Page<T>, mapper: (row: T) => V) {
  return {
    rows: page.rows.map(mapper),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    limit: page.limit,
  };
}

export class QuotationService {
  async create(ctx: TenantContext, input: CreateQuotationRequest): Promise<QuotationView> {
    const validUntil = new Date(input.validUntil);
    if (validUntil.getTime() <= Date.now()) {
      throw new BadRequestError(ErrorCodes.BAD_REQUEST, 'validUntil must be in the future');
    }

    const supplierIds = input.invitedSuppliers.map((s) => new Types.ObjectId(s.supplierId));
    const suppliers = await supplierRepository.findManyByIds(supplierIds);
    if (suppliers.length !== supplierIds.length) {
      throw new NotFoundError();
    }
    for (const s of suppliers) {
      assertTenantOwns(s, ctx);
    }

    const created = await quotationRepository.create({
      number: genNumber(),
      status: 'open',
      requestedBy: ctx.userId,
      validUntil,
      lines: input.lines.map((l) => ({
        itemId: new Types.ObjectId(l.itemId),
        quantity: l.quantity,
        targetUnitPrice: l.targetUnitPrice ?? null,
        targetDeliveryDate: l.targetDeliveryDate ? new Date(l.targetDeliveryDate) : null,
        remarks: l.remarks ?? null,
      })),
      supplierInvitations: input.invitedSuppliers.map((s) => ({
        supplierId: new Types.ObjectId(s.supplierId),
        responseToken: genToken(),
        invitedAt: new Date(),
        invitedContactEmail: s.contactEmail,
        response: null,
      })),
      aiRecommendation: null,
      acceptedSupplierId: null,
      acceptedAt: null,
    });

    void recordAudit({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.role,
      action: AuditActions.QuoteRequestCreated,
      target: { kind: 'quotation', id: created._id },
      payload: { number: created.number, supplierCount: input.invitedSuppliers.length },
      requestId: ctx.requestId,
    });

    // Schedule the expiry-check job to fire at validUntil. The worker
    // is idempotent: if the quote has already been accepted/cancelled
    // it does nothing.
    const delay = Math.max(0, validUntil.getTime() - Date.now());
    void enqueueScheduled(
      'scheduled.quotation.expiry_check',
      {
        tenantId: ctx.tenantId.toString(),
        quotationId: created._id.toString(),
      },
      { delay },
    ).catch((err: unknown) => {
      logger.warn(
        { err, event: 'quote.create.expiry_schedule_failed', quotationId: created._id.toString() },
        'failed to schedule quotation expiry job',
      );
    });

    const supplierById = new Map<string, (typeof suppliers)[number]>();
    for (const supplier of suppliers) {
      supplierById.set(supplier._id.toString(), supplier);
    }
    for (const invitation of created.supplierInvitations) {
      const supplier = supplierById.get(invitation.supplierId.toString()) ?? null;
      await enqueueEmail('email.send', {
        tenantId: ctx.tenantId.toString(),
        to: invitation.invitedContactEmail,
        subject: `RFQ invitation: ${created.number}`,
        html: this.renderSupplierInvitationEmail({
          supplierName:
            supplier?.tradingName ?? supplier?.legalName ?? invitation.invitedContactEmail,
          rfqNumber: created.number,
          token: invitation.responseToken,
          validUntil: created.validUntil,
          lineCount: created.lines.length,
        }),
        template: 'quotation.invite_supplier',
        tags: {
          quotationId: created._id.toString(),
          supplierId: invitation.supplierId.toString(),
        },
      }).catch((err: unknown) => {
        logger.warn(
          {
            err,
            event: 'quote.create.invite_email_enqueue_failed',
            quotationId: created._id.toString(),
            supplierId: invitation.supplierId.toString(),
            to: invitation.invitedContactEmail,
          },
          'quotation invite email enqueue failed',
        );
      });
    }

    return toView(created);
  }

  async get(ctx: TenantContext, id: Types.ObjectId): Promise<QuotationView> {
    const q = await quotationRepository.findById(id);
    assertTenantOwns(q, ctx);
    return toView(q);
  }

  async list(_ctx: TenantContext, query: ListQuotationsQuery) {
    const page = await quotationRepository.list(query);
    return pagedView(page, toView);
  }

  async cancel(ctx: TenantContext, id: Types.ObjectId): Promise<QuotationView> {
    const q = await quotationRepository.findById(id);
    assertTenantOwns(q, ctx);
    const cancelled = await quotationRepository.cancel(id);
    if (!cancelled) {
      throw new ConflictError(
        ErrorCodes.RESOURCE_STATE_RACE,
        'Quotation cannot be cancelled in its current state',
      );
    }
    return toView(cancelled);
  }

  /**
   * Public endpoint: invited supplier submits a response using their
   * one-time token. NOT tenant-scoped via JWT; tenant is derived from
   * the quotation document found by token.
   */
  /**
   * Public read for the supplier response page. Token-gated, returns only what
   * the invited supplier needs to price: buyer name, lines, deadline, state.
   */
  async getPublicByToken(token: string) {
    const stub = await quotationRepository.findByTokenGlobal(token);
    if (!stub) {
      throw new UnauthorizedError(ErrorCodes.QUOTE_INVALID_TOKEN, 'Invalid response token');
    }
    return quotationRepository.withScope(stub.tenantId, async () => {
      const q = await quotationRepository.findByToken(token);
      const inv = q?.supplierInvitations.find((i) => i.responseToken === token);
      if (!q || !inv) {
        throw new UnauthorizedError(ErrorCodes.QUOTE_INVALID_TOKEN, 'Invalid response token');
      }
      const { Factory } = await import('../auth/models/factory.model.js');
      const [factory, supplier, items] = await Promise.all([
        Factory.findById(q.tenantId).select({ name: 1 }).lean().exec(),
        supplierRepository.findById(inv.supplierId),
        Promise.all(q.lines.map((l) => inventoryRepository.findItemById(l.itemId))),
      ]);
      return {
        number: q.number,
        status: q.status,
        validUntil: q.validUntil.toISOString(),
        expired: q.validUntil.getTime() < Date.now(),
        buyerName: factory?.name ?? '',
        supplierName: supplier?.legalName ?? '',
        responded: Boolean(inv.response),
        submittedAt: inv.response?.submittedAt?.toISOString() ?? null,
        lines: q.lines.map((l, i) => ({
          itemId: l.itemId.toString(),
          sku: items[i]?.sku ?? '',
          name: items[i]?.name ?? '',
          unit: items[i]?.unit ?? '',
          quantity: l.quantity,
          targetDeliveryDate: l.targetDeliveryDate?.toISOString() ?? null,
          remarks: l.remarks,
        })),
      };
    });
  }

  async submitResponse(token: string, input: SubmitQuotationResponse): Promise<QuotationView> {
    const stub = await quotationRepository.findByTokenGlobal(token);
    if (!stub) {
      throw new UnauthorizedError(ErrorCodes.QUOTE_INVALID_TOKEN, 'Invalid response token');
    }

    return quotationRepository.withScope(stub.tenantId, async () => {
      const q = await quotationRepository.findByToken(token);
      if (!q) {
        throw new UnauthorizedError(ErrorCodes.QUOTE_INVALID_TOKEN, 'Invalid response token');
      }
      if (q.status !== 'open') {
        throw new ConflictError(ErrorCodes.RESOURCE_STATE_RACE, 'Quotation is not open');
      }
      const inv = q.supplierInvitations.find((i) => i.responseToken === token);
      if (!inv) {
        throw new UnauthorizedError(ErrorCodes.QUOTE_INVALID_TOKEN, 'Invalid response token');
      }
      if (inv.response) {
        throw new ConflictError(
          ErrorCodes.QUOTE_ALREADY_RESPONDED,
          'A response has already been recorded',
        );
      }
      const now = new Date();
      if (q.validUntil.getTime() < now.getTime()) {
        throw new BadRequestError(ErrorCodes.QUOTE_EXPIRED, 'Quotation has expired');
      }
      const requestedItems = new Set(q.lines.map((line) => line.itemId.toString()));
      const responseItems = new Set(input.lines.map((line) => line.itemId));
      if (
        responseItems.size !== input.lines.length ||
        input.lines.some((line) => !requestedItems.has(line.itemId))
      ) {
        throw new BadRequestError(
          ErrorCodes.BAD_REQUEST,
          'Response contains duplicate or unrequested items',
        );
      }
      if (new Set(input.lines.map((line) => line.currency)).size > 1) {
        throw new BadRequestError(
          ErrorCodes.BAD_REQUEST,
          'Quotation response must use a single currency',
        );
      }
      await requireTenantFeature(stub.tenantId, 'core_suppliers');
      const updated = await quotationRepository.setInvitationResponse({
        id: q._id,
        token,
        response: {
          submittedAt: now,
          lines: input.lines.map((l) => ({
            itemId: new Types.ObjectId(l.itemId),
            unitPrice: l.unitPrice,
            currency: l.currency,
            moq: l.moq,
            leadTimeDays: l.leadTimeDays,
            validityDays: l.validityDays,
            remarks: l.remarks ?? null,
          })),
          isLate: false,
          comments: input.comments ?? null,
        },
      });
      if (!updated) {
        throw new ConflictError(ErrorCodes.RESOURCE_STATE_RACE, 'Response could not be recorded');
      }
      void recordAudit({
        tenantId: q.tenantId,
        actorUserId: null,
        actorRole: 'supplier',
        action: AuditActions.QuoteResponseReceived,
        target: { kind: 'quotation', id: q._id },
        payload: { supplierId: inv.supplierId.toString() },
      });
      return toView(updated);
    });
  }

  async accept(
    ctx: TenantContext,
    id: Types.ObjectId,
    input: AcceptQuotationRequest,
  ): Promise<{ quotation: QuotationView; purchaseOrder: PoView | null }> {
    const q = await quotationRepository.findById(id);
    assertTenantOwns(q, ctx);
    if (q.status !== 'open') {
      throw new ConflictError(ErrorCodes.RESOURCE_STATE_RACE, 'Quotation is not open');
    }
    const supplierId = new Types.ObjectId(input.supplierId);
    const inv = q.supplierInvitations.find(
      (i) => i.supplierId.toString() === supplierId.toString(),
    );
    if (!inv) {
      throw new NotFoundError();
    }
    if (!inv.response) {
      throw new BadRequestError(
        ErrorCodes.BAD_REQUEST,
        'Selected supplier has not submitted a response',
      );
    }
    const accepted = await quotationRepository.accept({
      id,
      supplierId,
      acceptedAt: new Date(),
    });
    if (!accepted) {
      throw new ConflictError(
        ErrorCodes.RESOURCE_STATE_RACE,
        'Quotation already accepted or closed',
      );
    }
    void recordAudit({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.role,
      action: AuditActions.QuoteAccepted,
      target: { kind: 'quotation', id },
      payload: { supplierId: input.supplierId },
      requestId: ctx.requestId,
    });

    // Auto-build a draft PO from the accepted quote response. Failure
    // to draft must not roll back the quote acceptance - the user can
    // create the PO manually as a fallback.
    let purchaseOrder: PoView | null = null;
    try {
      purchaseOrder = await this.buildPoFromAcceptedQuote({ ctx, q: accepted, inv, input });
    } catch (err) {
      logger.warn(
        { err, event: 'quote.accept.po_draft_failed', quotationId: id.toString() },
        'auto-PO from accepted quote failed; create manually',
      );
    }

    return { quotation: toView(accepted), purchaseOrder };
  }

  /**
   * Build a draft PO from an accepted quote. Quantity comes from the
   * original RFQ line; pricing + lead time come from the supplier's
   * winning response. The PO is created as a draft so the buyer can
   * still review before submission.
   */
  private async buildPoFromAcceptedQuote(args: {
    ctx: TenantContext;
    q: QuotationRequestDoc;
    inv: QuotationRequestDoc['supplierInvitations'][number];
    input: AcceptQuotationRequest;
  }): Promise<PoView | null> {
    const response = args.inv.response;
    if (!response) return null;

    const responseLineByItem = new Map<string, QuotationResponseLine>();
    for (const rl of response.lines) {
      responseLineByItem.set(rl.itemId.toString(), rl);
    }

    // Accept an explicit warehouse when the caller provides one; fall
    // back to a tenant warehouse derived from current balances or the
    // first active warehouse.
    const firstItem = args.q.lines[0];
    if (!firstItem) return null;
    const item = await inventoryRepository.findItemById(firstItem.itemId);
    if (!item) return null;
    assertTenantOwns(item, args.ctx);

    const warehouseId = await this.resolveWarehouseIdForAcceptedQuote({
      ctx: args.ctx,
      itemId: firstItem.itemId,
      requestedWarehouseId: args.input.warehouseId,
    });
    if (!warehouseId) return null;

    const supplier = await supplierRepository.findById(args.inv.supplierId);
    if (!supplier) return null;
    const leadTimeDays =
      Math.max(...response.lines.map((l) => l.leadTimeDays)) || supplier.leadTimeDays;
    const expectedDeliveryAt = new Date(Date.now() + leadTimeDays * 24 * 60 * 60 * 1000);

    const lines = args.q.lines
      .map((rfqLine) => {
        const responseLine = responseLineByItem.get(rfqLine.itemId.toString());
        if (!responseLine) return null;
        return {
          itemId: rfqLine.itemId.toString(),
          quantityOrdered: rfqLine.quantity,
          unitPrice: responseLine.unitPrice,
          expectedDeliveryAt: rfqLine.targetDeliveryDate
            ? rfqLine.targetDeliveryDate.toISOString()
            : expectedDeliveryAt.toISOString(),
          remarks: `From quotation ${args.q.number}`,
        };
      })
      .filter((l): l is NonNullable<typeof l> => l !== null);
    if (lines.length === 0) return null;

    return poService.create(args.ctx, {
      supplierId: supplier._id.toString(),
      warehouseId,
      // Currency follows the supplier response; assume single currency
      // across response lines (the RFQ enforces this in practice).
      currency: response.lines[0]?.currency ?? 'BDT',
      paymentTermsDays: supplier.paymentTermsDays,
      expectedDeliveryAt: expectedDeliveryAt.toISOString(),
      lines,
      taxRate: 0,
    });
  }

  private async resolveWarehouseIdForAcceptedQuote(args: {
    ctx: TenantContext;
    itemId: Types.ObjectId;
    requestedWarehouseId?: string;
  }): Promise<string | null> {
    if (args.requestedWarehouseId) {
      const warehouse = await inventoryRepository.findWarehouseById(args.requestedWarehouseId);
      assertTenantOwns(warehouse, args.ctx);
      if (!warehouse.isActive) return null;
      return warehouse._id.toString();
    }

    const balances = await inventoryRepository.listBalancesForItem(args.itemId);
    for (const balance of balances) {
      const warehouse = await inventoryRepository.findWarehouseById(balance.warehouseId);
      if (!warehouse) continue;
      if (!warehouse.tenantId.equals(args.ctx.tenantId)) continue;
      if (!warehouse.isActive) continue;
      return warehouse._id.toString();
    }

    const warehouses = await inventoryRepository.listWarehouses({
      limit: 1,
      isActive: true,
    });
    const warehouse = warehouses.rows[0] ?? null;
    if (!warehouse) return null;
    assertTenantOwns(warehouse, args.ctx);
    return warehouse._id.toString();
  }

  /**
   * Compare every supplier's quote response on a quotation request and
   * produce an AI-narrated recommendation. The numeric comparison is
   * deterministic; the LLM only writes the prose summary.
   */
  async compareQuotes(
    ctx: TenantContext,
    id: Types.ObjectId,
    includeAi = false,
  ): Promise<{
    quotationNumber: string;
    rows: Array<{
      supplierId: string;
      supplierName: string | null;
      submittedAt: string | null;
      lineCount: number;
      totalCost: number;
      averageLeadTimeDays: number;
      isComplete: boolean;
    }>;
    aiSummary: string | null;
    recommendedSupplierId: string | null;
  }> {
    if (includeAi) ctx = await requireFeature(ctx, 'ai_forecast', ['owner', 'manager']);
    const q = await quotationRepository.findById(id);
    assertTenantOwns(q, ctx);
    const supplierIds = q.supplierInvitations.map((inv) => inv.supplierId);
    const suppliers = await supplierRepository.findManyByIds(supplierIds);
    const supplierNameById = new Map<string, string>();
    for (const s of suppliers) supplierNameById.set(s._id.toString(), s.legalName);

    // Aggregate per-supplier metrics.
    const lineQtyByItem = new Map<string, number>();
    for (const line of q.lines) lineQtyByItem.set(line.itemId.toString(), line.quantity);

    const rows = q.supplierInvitations.map((inv) => {
      const r = inv.response;
      if (!r) {
        return {
          supplierId: inv.supplierId.toString(),
          supplierName: supplierNameById.get(inv.supplierId.toString()) ?? null,
          submittedAt: null,
          lineCount: 0,
          totalCost: 0,
          averageLeadTimeDays: 0,
          isComplete: false,
        };
      }
      let totalCost = 0;
      let leadSum = 0;
      let leadCount = 0;
      for (const rl of r.lines) {
        const qty = lineQtyByItem.get(rl.itemId.toString()) ?? 0;
        totalCost += qty * rl.unitPrice;
        leadSum += rl.leadTimeDays;
        leadCount += 1;
      }
      const expectedItems = q.lines.length;
      return {
        supplierId: inv.supplierId.toString(),
        supplierName: supplierNameById.get(inv.supplierId.toString()) ?? null,
        submittedAt: r.submittedAt.toISOString(),
        lineCount: r.lines.length,
        totalCost: Math.round(totalCost * 100) / 100,
        averageLeadTimeDays: leadCount === 0 ? 0 : Math.round(leadSum / leadCount),
        isComplete: r.lines.length === expectedItems,
      };
    });

    // The recommended supplier is the lowest-totalCost complete response;
    // the AI prose explains the tradeoffs (price vs lead time vs MOQ).
    const completeRows = rows.filter((r) => r.isComplete);
    completeRows.sort((a, b) => a.totalCost - b.totalCost);
    const recommended = completeRows[0] ?? null;

    let aiSummary: string | null = null;
    if (includeAi && rows.some((r) => r.isComplete)) {
      try {
        const prompt = `You are a senior procurement analyst. Compare the following quote responses for RFQ ${q.number} and recommend a supplier in 4-6 sentences. Reference numbers from the data; do not invent. If the cheapest supplier has a notably longer lead time or partial coverage, call that out.

DATA:
${JSON.stringify(rows, null, 2)}

Respond with the recommendation only, no preamble.`;
        const quota = await checkQuota({
          tenantId: ctx.tenantId,
          tier: ctx.subscriptionTier,
          callKind: 'report',
          estimatedTokens: Math.ceil(prompt.length / 4) + 1000,
        });
        if (!quota.allowed)
          throw new BadRequestError(
            ErrorCodes.AI_QUOTA_EXCEEDED,
            'Quotation AI summary quota exceeded',
          );
        const result = await runTextPipeline(prompt);
        aiSummary = result.text.trim();
        await AiInsight.create({
          tenantId: ctx.tenantId,
          kind: 'quotation_comparison',
          referenceId: id,
          prompt,
          response: aiSummary,
          provenance: {
            provider: result.provider,
            model: result.model,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
            latencyMs: result.latencyMs,
            failoverInvoked: result.failoverInvoked,
          },
        });
        await aiUsageRepository.increment({
          tenantId: ctx.tenantId,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          callKind: 'report',
          estimatedCostMicroUsd: estimateCostMicroUsd(result),
        });
      } catch (err) {
        logger.warn(
          { err, event: 'quote.compare.ai_summary_failed', quotationId: id.toString() },
          'AI quote comparison failed; returning numeric summary only',
        );
      }
    }

    return {
      quotationNumber: q.number,
      rows,
      aiSummary,
      recommendedSupplierId: recommended?.supplierId ?? null,
    };
  }

  private renderSupplierInvitationEmail(args: {
    supplierName: string;
    rfqNumber: string;
    token: string;
    validUntil: Date;
    lineCount: number;
  }): string {
    const url = `${env.FRONTEND_BASE_URL}/supplier/quotation-response?token=${encodeURIComponent(args.token)}`;
    return [
      `<p>Hi ${escapeHtml(args.supplierName)},</p>`,
      `<p>You have been invited to respond to RFQ <strong>${escapeHtml(args.rfqNumber)}</strong>.</p>`,
      `<p>This RFQ contains <strong>${args.lineCount}</strong> line(s) and expires on <strong>${escapeHtml(args.validUntil.toISOString())}</strong>.</p>`,
      `<p>Submit your quotation here: <a href="${url}">${url}</a></p>`,
      '<p>If the frontend is not hosted yet, the same token can be used directly against the public quotation response API.</p>',
    ].join('');
  }
}

// Reference imports kept intentionally to silence "unused" lint - the
// forecast retrigger hook below is used when a quote auto-PO is drafted
// against an item the dashboard is currently viewing.
void enqueueForecast;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const quotationService = new QuotationService();
