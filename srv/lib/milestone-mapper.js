'use strict';

/**
 * Converts an ISO date string (YYYY-MM-DD) to SAP OData /Date(ms)/ format.
 */
function toODataDate(isoDate) {
  const ms = new Date(isoDate).getTime();
  return `/Date(${ms})/`;
}

/**
 * Determines BillingPlanMilestoneUsage code:
 *   Z001 = first milestone
 *   Z002 = intermediate milestones
 *   Z003 = final milestone
 */
function getMilestoneUsage(index, total) {
  if (index === 0) return 'Z001';
  if (index === total - 1) return 'Z003';
  return 'Z002';
}

/**
 * Maps LLM-extracted milestones to SAP POST payload objects.
 * Applies all hardcoded business rules from the reference data.
 *
 * @param {object[]} milestones - Raw milestone objects from LLM tool output
 * @param {string} salesOrder   - SAP Sales Order ID
 * @param {string} billingPlan  - SAP Billing Plan number (fetched from S/4)
 * @param {number} [contractTotal] - Total contract value. The final F2 item
 *   (date category 05, billing rule 3) carries the FULL contract value at
 *   0 %, because the final invoice offsets the FAZ down payments. This
 *   matches real billing plans in the customer system (e.g. SO 40168457).
 * @returns {object[]} Array of SAP OData POST payload objects
 */
function mapToSAPPayload(milestones, salesOrder, billingPlan, contractTotal) {
  const total = milestones.length;
  const fullValue = Number(contractTotal) > 0
    ? Number(contractTotal)
    : milestones.reduce((s, m) => s + Number(m.amount || 0), 0);

  return milestones.map((m, i) => {
    const isFinal = i === total - 1;
    const odataDate = toODataDate(m.billingDate);

    // Only fields that API_SALES_ORDER_SRV (S/4HANA 2025 FPS02) marks as
    // creatable on A_SalesOrderBillingPlanItem are sent. SalesOrder/BillingPlan
    // come from the URL; TransactionCurrency, ServiceEndDate, BillingPlanType,
    // BillingRule (4/3), MilestoneUsage (Z001–Z003) and AdoptingBillingDateID
    // are read-only and are derived by S/4 from the date category (03/05).
    const payload = {
      BillingPlanDateCategory:     isFinal ? '05' : '03',
      BillingPlanBillingDate:      odataDate,
      BillingPlanAmount:           (isFinal ? fullValue : Number(m.amount)).toFixed(2),
      BillingPlanAmountPercent:    isFinal ? '0.00' : Number(m.percentage).toFixed(2),
      ProposedBillingDocumentType: isFinal ? 'F2' : 'FAZ',
      BillingBlockReason:          '02',
    };
    if (m.paymentTerms) payload.CustomerPaymentTerms = String(m.paymentTerms).toUpperCase();
    return payload;
  });
}

/**
 * Fields S/4 derives from the date category. Used only to compare what was
 * created against the expected reference values (see s4-client verification).
 */
function expectedDerivedFields(index, total) {
  const isFinal = index === total - 1;
  return {
    BillingPlanBillingRule:    isFinal ? '3' : '4',
    BillingPlanMilestoneUsage: getMilestoneUsage(index, total),
    BillingPlanType:           'Z1',
  };
}

module.exports = { mapToSAPPayload, toODataDate, getMilestoneUsage, expectedDerivedFields };
