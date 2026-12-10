# Billing Milestone Agent – Deployment Runbook

Target landscape: SAP BTP subaccount on AWS Europe (eu10), Cloud Foundry space **`AI QUA`**,
SAP AI Core (extended plan), S/4HANA 2025 FPS02 private cloud via SAP Cloud Connector,
with **principal propagation** (every billing plan change in S/4 is posted under the approving user's own S/4 user).

```
Browser ──► App Router (XSUAA login) ──► billing-milestone-srv (CAP, Node.js)
                                             │            │
                                             │            └─► SAP AI Core – gemini-2.5-pro / claude-4.5-sonnet
                                             └─► Destination S4HANA_Billing ─► Cloud Connector ─► S/4HANA
                                                 (PrincipalPropagation: user JWT → X.509 cert → S/4 user)
```

| Who | Section |
|---|---|
| BTP admin | 1, 4, 6 |
| Cloud Connector / Basis admin | 2, 3 |
| S/4 security admin | 3.3, 5 |
| Developer | 4 |

---

## 1. BTP prerequisites (BTP admin)

1. The CF space `AI QUA` exists, and the deploying user has the **Space Developer** role in it.
2. Entitlements in the subaccount: `xsuaa` (application), `destination` (lite), `connectivity` (lite).
3. The **SAP AI Core instance on the *extended* plan**, `aicore-ai-qua`, is in the space `AI QUA`. It is already set in `mta.yaml` → resource `billing-aicore`.
4. AI Core deployments (resource group `default`) that are already RUNNING:
   - `de787be13da702fd`: gemini-2.5-pro (default)
   - `d2ce7dc6d821d933`: anthropic--claude-4.5-sonnet
5. Identity provider: the e-mail address users log in with must equal the e-mail address in their S/4 user master (SU01). Principal propagation maps users by this e-mail (see 3.3).

## 2. Cloud Connector (Basis admin)

1. **System certificate:** *Configuration → On Premise → System Certificate*. Create or import one; the S/4 ICM must trust its issuer.
2. **CA certificate for principal propagation:** *Configuration → On Premise → CA Certificate*. Create or import the CA that signs the short-lived user certificates.
3. **Principal propagation settings:** *Configuration → On Premise → Principal Propagation*. Set the subject pattern to `CN=${email}` with a validity of 10 minutes.
4. **Trust the subaccount:** *Cloud To On-Premise → Principal Propagation → Synchronize*. This trusts the subaccount's IdP.
5. **Access control** (*Cloud To On-Premise → Access Control*):
   - Back-end type: ABAP System. Protocol: **HTTPS**. Internal host: `<S/4 QA host>:<HTTPS port>`.
   - Virtual host: e.g. `s4qua:443`. Principal type: **X.509 Certificate (General Usage)**.
   - Resource: `/sap/opu/odata/sap/API_SALES_ORDER_SRV`, with access policy **Path and all sub-paths**.
6. Note the **Location ID** if the Cloud Connector uses one.

## 3. S/4HANA (Basis / security admin)

### 3.1 Activate the OData service
In `/IWFND/MAINT_SERVICE`, check that `API_SALES_ORDER_SRV` is active for the system alias.

### 3.2 Trust the Cloud Connector (STRUST + ICM profile)
1. In `STRUST`, import the Cloud Connector **CA certificate** (2.2) into the *SSL Server Standard* PSE.
2. Set the profile parameters (RZ10), then restart the ICM:
   - `icm/HTTPS/verify_client = 1`
   - `login/certificate_mapping_rulebased = 1`
   - `icm/trusted_reverse_proxy_0 = SUBJECT="<subject of SCC system cert>", ISSUER="<issuer of SCC system cert>"`

### 3.3 Map certificates to users (CERTRULE)
1. In `CERTRULE`, upload a sample user certificate. You can download one from Cloud Connector *Principal Propagation → Create Sample Certificate*.
2. Add a rule: certificate attribute `CN` → login as **E-Mail**.

### 3.4 Authorizations per business user
Each business user who posts billing plans needs:
- Authorization to start the OData service: `S_SERVICE`, through a role containing `API_SALES_ORDER_SRV` (IWSG / IWSV).
- Change authorization for sales orders in their sales organisations: `V_VBAK_VKO` with activity 02, plus `V_VBAK_AAT` for the order types used.

## 4. Deploy (developer)

Prerequisites: [cf CLI v8](https://github.com/cloudfoundry/cli), the MultiApps plugin (`cf install-plugin multiapps`), and the [Cloud MTA Build Tool](https://sap.github.io/cloud-mta-build-tool/) (`npm i -g mbt`). Alternatively, use SAP Business Application Studio, where all of these are preinstalled.

```bash
cf login -a https://api.cf.eu10.hana.ondemand.com      # use the API endpoint shown in the subaccount overview
cf target -o "<org>" -s "AI QUA"
mbt build                                               # → mta_archives/billing-milestone-agent_1.0.0.mtar
cf deploy mta_archives/billing-milestone-agent_1.0.0.mtar
```

This creates: `billing-milestone-router` (the app URL users open), `billing-milestone-srv`, and the service instances `billing-xsuaa`, `billing-destination` and `billing-connectivity`. It binds the existing AI Core instance.

## 5. Destination `S4HANA_Billing` (BTP admin)

BTP Cockpit → subaccount → *Connectivity → Destinations → New Destination*.
The name is **case-sensitive** and must match `S4_DESTINATION` in `mta.yaml`.

| Field | Value |
|---|---|
| Name | `S4HANA_Billing` |
| Type | HTTP |
| URL | the Cloud Connector virtual host. In QA this is the same one the existing `Q01` destination uses. Use `http`, because Cloud Connector does the TLS. |
| Proxy Type | OnPremise |
| Authentication | **PrincipalPropagation** |
| Location ID | **required** if the Cloud Connector has one (QA: the same as destination `Q01`) |
| Additional property `sap-client` | `100` (S/4 QA client) |

Test it with the read-only check `https://<app URL>/s4check?salesOrder=<an order with a billing plan>`. It should return `"ok": true` and the order's existing billing plan dates.

**Check Connection** should return a reachable status. A 401/403 on the check is normal for principal propagation, because no user is attached.

## 6. Roles and first test (BTP admin + key user)

1. Assign the role collection **`BillingMilestoneAgent_User`** to the testers (*Security → Users*).
2. Open the App Router URL. Log in, upload a contract and pick a **test sales order that has an empty billing plan**. The billing plan header must exist; the API cannot create it. VA01 creates it automatically through billing plan type Z1.
3. Review the milestones and their contract sources, then click **Create in SAP S/4HANA**.
4. In `VA03` → Billing Plan, check:
   - FAZ dates: date category 03, rule 4, usage Z001, then Z002…
   - Final F2 date: category 05, rule 3, usage Z003, full contract value at 0 %.
   - In the change log (*Environment → Changes*), the change was made by **the tester's own user**, which proves principal propagation works.

## Behaviour notes

- **All or nothing:** all dates are posted in one OData `$batch` changeset. If S/4 rejects one, nothing is created and the S/4 message is shown.
- **No duplicates:** if the billing plan already has dates, the agent refuses to post. Clear them in VA02 first.
- **Fields derived by S/4:** billing rule, milestone usage, billing plan type and fixed-date ID are read-only in the API. S/4 derives them from the date category customizing. After posting, the agent reads the plan back and warns if they differ from the expected pattern.
- **Sessions are kept in memory**, so the app runs as one instance and a restart loses work in progress.
- **Secrets:** none in Git. AI Core credentials come from the service binding, and S/4 access comes from the destination plus principal propagation.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `403 CSRF token validation failed` from the App Router | Browser cache is serving an old `index.html`. Hard-refresh the page. |
| `No billing plan found for SalesOrder …` | The order has no header billing plan. Check the item category / billing plan type in VA02. |
| `401` / `403` from S/4 when posting | Principal propagation is incomplete. Check CERTRULE (3.3), the ICM parameters (3.2) and the user's e-mail in SU01. |
| `AI Core error 404` | A deployment ID in `mta.yaml` is wrong, or the deployment is not RUNNING. |
| Contract analysis times out | Large documents. The App Router timeout is 300 s (`mta.yaml`). |
