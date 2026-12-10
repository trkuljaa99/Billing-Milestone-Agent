'use strict';

/**
 * S/4HANA OData client for billing plan items.
 *
 * Two connection modes:
 *  - BTP (production): set S4_DESTINATION to the name of a BTP Destination
 *    (ProxyType OnPremise → Cloud Connector → S/4HANA private cloud).
 *    If the destination uses PrincipalPropagation, the approving user's JWT
 *    is forwarded so the change is posted under that user's name in S/4.
 *  - Local (mock / dev): S4_BASE_URL (+ optional S4_USERNAME / S4_PASSWORD).
 *
 * The SAP Cloud SDK handles CSRF token fetching, cookies, Cloud Connector
 * proxying and destination caching.
 */

const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');

const SERVICE_PATH = '/sap/opu/odata/sap/API_SALES_ORDER_SRV';

function getDestination(jwt) {
  const name = process.env.S4_DESTINATION;
  if (name) {
    return { destinationName: name, jwt: jwt || undefined, useCache: true };
  }
  const base = process.env.S4_BASE_URL;
  if (!base) {
    throw new Error('S/4HANA connection is not configured: set S4_DESTINATION (BTP) or S4_BASE_URL (local).');
  }
  return {
    url:      base.replace(SERVICE_PATH, ''),
    username: process.env.S4_USERNAME || undefined,
    password: process.env.S4_PASSWORD || undefined,
  };
}

const odataKey = v => String(v).replace(/'/g, "''");

function describeError(err) {
  const r = err.response || err.cause?.response;
  if (r) {
    const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
    const sapMsg = r.data?.error?.message?.value;
    return `${r.status} ${sapMsg || body}`.slice(0, 1000);
  }
  return err.message;
}

/**
 * GET /A_SalesOrder('{SalesOrder}')/to_BillingPlan
 * Returns the BillingPlan number string.
 * NOTE: path taken from the mock S/4 server — verify against the customer's
 * $metadata (S/4HANA 2025 FPS02) before go-live.
 */
async function getBillingPlanId(salesOrder, { jwt } = {}) {
  const so = odataKey(salesOrder);
  // Tried in order; the first one that returns a BillingPlan wins.
  // A_SalesOrderBillingPlanItem is confirmed in the customer system (2025 FPS02);
  // it only helps if the plan already has items, so header lookups come first.
  const attempts = [
    { url: `${SERVICE_PATH}/A_SalesOrder('${so}')/to_BillingPlan`, params: { $select: 'BillingPlan' } },
    { url: `${SERVICE_PATH}/A_SalesOrderBillingPlan`,     params: { $filter: `SalesOrder eq '${so}'`, $select: 'BillingPlan', $top: '1' } },
    { url: `${SERVICE_PATH}/A_SalesOrderBillingPlanItem`, params: { $filter: `SalesOrder eq '${so}'`, $select: 'BillingPlan', $top: '1' } },
  ];
  const errors = [];
  for (const a of attempts) {
    try {
      const res = await executeHttpRequest(getDestination(jwt), {
        method: 'get', url: a.url, params: a.params, headers: { Accept: 'application/json' },
      });
      const d = res.data?.d;
      const id = d?.BillingPlan ?? d?.results?.[0]?.BillingPlan;
      if (id) return id;
      errors.push(`${a.url}: no billing plan`);
    } catch (err) {
      errors.push(`${a.url}: ${describeError(err)}`);
    }
  }
  throw new Error(`No billing plan found for SalesOrder ${salesOrder}. ` +
    `Make sure the sales order has a billing plan (VA02). Details: ${errors.join(' | ')}`.slice(0, 1500));
}

/**
 * POSTs a single billing plan item.
 */
async function createBillingPlanItem(salesOrder, billingPlan, payload, { jwt } = {}) {
  try {
    const res = await executeHttpRequest(getDestination(jwt), {
      method:  'post',
      url:     `${SERVICE_PATH}/A_SalesOrderBillingPlan(SalesOrder='${odataKey(salesOrder)}',BillingPlan='${odataKey(billingPlan)}')/to_BillingPlanItem`,
      data:    payload,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    }, { fetchCsrf: true });
    return res.data;
  } catch (err) {
    throw new Error(`POST BillingPlanItem failed: ${describeError(err)}`);
  }
}

/**
 * Fetches the billing plan ID for the sales order, then creates all milestone items sequentially.
 * Returns { billingPlanId, count }.
 */
async function createAllMilestones(salesOrder, sapPayloads, { jwt } = {}) {
  const billingPlanId = await getBillingPlanId(salesOrder, { jwt });

  let count = 0;
  for (const payload of sapPayloads) {
    const enrichedPayload = { ...payload, BillingPlan: billingPlanId };
    await createBillingPlanItem(salesOrder, billingPlanId, enrichedPayload, { jwt });
    count++;
  }

  return { billingPlanId, count };
}

module.exports = { getBillingPlanId, createBillingPlanItem, createAllMilestones, SERVICE_PATH };
