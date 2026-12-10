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
    // ABAP logon/error pages are HTML — show only their <title>
    const title  = (/<title>([^<]*)<\/title>/i.exec(body) || [])[1];
    return `${r.status} ${sapMsg || (title ? `[S/4 page] ${title}` : body)}`.slice(0, 1000);
  }
  return err.message;
}

function statusOf(err) {
  return (err.response || err.cause?.response)?.status;
}

/** Appends an OData query with proper percent-encoding (the SDK leaves spaces raw). */
function withQuery(path, query) {
  const qs = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return qs ? `${path}?${qs}` : path;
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
    withQuery(`${SERVICE_PATH}/A_SalesOrder('${so}')/to_BillingPlan`, { $select: 'BillingPlan' }),
    withQuery(`${SERVICE_PATH}/A_SalesOrderBillingPlan`,     { $filter: `SalesOrder eq '${so}'`, $select: 'BillingPlan', $top: '1' }),
    withQuery(`${SERVICE_PATH}/A_SalesOrderBillingPlanItem`, { $filter: `SalesOrder eq '${so}'`, $select: 'BillingPlan', $top: '1' }),
  ];
  const errors = [];
  for (const url of attempts) {
    try {
      const res = await executeHttpRequest(getDestination(jwt), {
        method: 'get', url, headers: { Accept: 'application/json' },
      });
      const d = res.data?.d;
      const id = d?.BillingPlan ?? d?.results?.[0]?.BillingPlan;
      if (id) return id;
      errors.push(`${url}: no billing plan`);
    } catch (err) {
      // Logon/authorization problems won't be fixed by another query — stop here
      const st = statusOf(err);
      if (st === 401 || st === 403) {
        throw new Error(`S/4 ${st === 401 ? 'logon failed (401)' : 'authorization missing (403)'} for the forwarded user: ${describeError(err)}. ` +
          (st === 401
            ? 'Principal propagation: check the Cloud Connector subject pattern and the CERTRULE mapping to the S/4 user.'
            : 'The S/4 user needs authorization for API_SALES_ORDER_SRV and sales order change.'));
      }
      errors.push(`${url}: ${describeError(err)}`);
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
 * Reads the existing items of a header billing plan.
 */
async function getBillingPlanItems(salesOrder, billingPlan, { jwt } = {}) {
  try {
    const res = await executeHttpRequest(getDestination(jwt), {
      method:  'get',
      url:     `${SERVICE_PATH}/A_SalesOrderBillingPlan(SalesOrder='${odataKey(salesOrder)}',BillingPlan='${odataKey(billingPlan)}')/to_BillingPlanItem`,
      headers: { Accept: 'application/json' },
    });
    return res.data?.d?.results || [];
  } catch (err) {
    throw new Error(`GET BillingPlanItems failed: ${describeError(err)}`);
  }
}

/**
 * Creates all items in ONE OData $batch changeset, so S/4 either creates all
 * of them or none (no half-built billing plans if one item is rejected).
 */
async function createItemsInChangeset(salesOrder, billingPlan, payloads, { jwt } = {}) {
  const CRLF = '\r\n';
  const batch = `batch_${Date.now()}`;
  const cs    = `changeset_${Date.now()}`;
  const path  = `A_SalesOrderBillingPlan(SalesOrder='${odataKey(salesOrder)}',BillingPlan='${odataKey(billingPlan)}')/to_BillingPlanItem`;

  const parts = payloads.map((p, i) => [
    `--${cs}`,
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    `Content-ID: ${i + 1}`,
    '',
    `POST ${path} HTTP/1.1`,
    'Content-Type: application/json',
    'Accept: application/json',
    '',
    JSON.stringify(p),
    '',
  ].join(CRLF)).join(CRLF);

  const body = [
    `--${batch}`,
    `Content-Type: multipart/mixed; boundary=${cs}`,
    '',
    parts,
    `--${cs}--`,
    `--${batch}--`,
    '',
  ].join(CRLF);

  let res;
  try {
    res = await executeHttpRequest(getDestination(jwt), {
      method:  'post',
      url:     `${SERVICE_PATH}/$batch`,
      data:    body,
      headers: { 'Content-Type': `multipart/mixed; boundary=${batch}`, Accept: 'multipart/mixed' },
    }, { fetchCsrf: true });
  } catch (err) {
    throw new Error(`$batch request failed: ${describeError(err)}`);
  }

  // Each operation in the response has its own "HTTP/1.1 <status>" line.
  // On a rolled-back changeset S/4 returns a single error response instead.
  const text     = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  const statuses = [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(m => Number(m[1]));
  const failed   = statuses.find(s => s >= 400);
  if (failed || statuses.length !== payloads.length) {
    const msg = (text.match(/"message"\s*:\s*\{[^}]*"value"\s*:\s*"([^"]+)"/) || [])[1];
    throw new Error(`S/4 rejected the billing plan (HTTP ${failed || res.status}): ${msg || text.slice(0, 800)}. Nothing was created.`);
  }
  return statuses.length;
}

/**
 * Creates all milestones on the sales order's header billing plan.
 *  - refuses if the plan already has dates (avoids duplicates); the user
 *    must clear them in VA02 or pass replace=false knowingly
 *  - all-or-nothing via $batch changeset (set S4_USE_BATCH=false to fall
 *    back to sequential POSTs, e.g. for the local mock)
 *  - reads the created items back so S/4-derived fields can be checked
 * Returns { billingPlanId, count, items }.
 */
async function createAllMilestones(salesOrder, sapPayloads, { jwt, allowExisting = false } = {}) {
  const billingPlanId = await getBillingPlanId(salesOrder, { jwt });

  const existing = await getBillingPlanItems(salesOrder, billingPlanId, { jwt });
  if (existing.length && !allowExisting) {
    throw new Error(`Billing plan ${billingPlanId} of Sales Order ${salesOrder} already has ${existing.length} date(s). ` +
      `Nothing was created. Remove the existing dates in VA02 first, or check that this is the right sales order.`);
  }

  let count;
  if (process.env.S4_USE_BATCH === 'false') {
    count = 0;
    for (const payload of sapPayloads) {
      await createBillingPlanItem(salesOrder, billingPlanId, payload, { jwt });
      count++;
    }
  } else {
    count = await createItemsInChangeset(salesOrder, billingPlanId, sapPayloads, { jwt });
  }

  let items = [];
  try { items = await getBillingPlanItems(salesOrder, billingPlanId, { jwt }); } catch { /* read-back is informational */ }
  return { billingPlanId, count, items };
}

module.exports = { getBillingPlanId, getBillingPlanItems, createBillingPlanItem, createAllMilestones, SERVICE_PATH };
