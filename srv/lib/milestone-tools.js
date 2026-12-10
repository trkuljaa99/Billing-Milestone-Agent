'use strict';

const TOOLS = [
  {
    name: 'propose_milestones',
    description: `Call this tool ONLY when you have enough information to propose a complete and accurate billing milestone table.

IMPORTANT: If you are uncertain about ANY date, amount, percentage, or other value — even slightly — do NOT call this tool. Instead, ask the user a specific clarifying question in plain text.

When called, this tool will display the milestone table to the user for review.`,
    input_schema: {
      type: 'object',
      required: ['milestones', 'totalAmount', 'currency', 'confidence'],
      properties: {
        milestones: {
          type: 'array',
          description: 'Ordered list of ALL payment milestones from the contract, including the final one. All are advance payments (FAZ). Percentages must sum to 100%.',
          items: {
            type: 'object',
            required: ['milestoneNumber', 'billingDate', 'amount', 'percentage', 'currency', 'source'],
            properties: {
              milestoneNumber: {
                type: 'integer',
                description: 'Sequential number starting at 1'
              },
              billingDate: {
                type: 'string',
                description: 'ISO 8601 date in YYYY-MM-DD format'
              },
              amount: {
                type: 'number',
                description: 'Absolute amount to be billed at this advance payment milestone'
              },
              percentage: {
                type: 'number',
                description: 'Percentage of total contract value for this payment (all percentages must sum to 100)'
              },
              currency: {
                type: 'string',
                description: 'ISO 4217 currency code, e.g. EUR'
              },
              description: {
                type: 'string',
                description: 'Optional: brief description of this milestone from the contract'
              },
              source: {
                type: 'object',
                description: 'Where in the contract this milestone comes from. Required for every milestone so the user can verify it against the document.',
                required: ['documentName', 'section', 'quote', 'basis'],
                properties: {
                  documentName: {
                    type: 'string',
                    description: 'File name of the uploaded document the milestone was found in, exactly as given in the "Files:" list'
                  },
                  section: {
                    type: 'string',
                    description: 'Chapter / clause / article / annex reference with its number and heading as printed in the contract, e.g. "§ 7.2 Terms of Payment" or "Annex B – Payment Schedule, row 3". Use "not numbered" if the passage has no heading.'
                  },
                  page: {
                    type: 'integer',
                    description: 'Page number (1-based) of the passage in the document, if known'
                  },
                  quote: {
                    type: 'string',
                    description: 'VERBATIM sentence(s) or table row from the contract that defines this payment, copied character-for-character in the original language, no paraphrasing, max ~400 characters'
                  },
                  basis: {
                    type: 'string',
                    enum: ['explicit', 'derived', 'assumption'],
                    description: 'explicit = date, amount and percentage are all stated literally in the quote; derived = calculated from the quote (e.g. "8 weeks after signing", "30% of the contract price"); assumption = not stated in the contract, inferred or confirmed by the user in chat'
                  },
                  derivation: {
                    type: 'string',
                    description: 'Required when basis is derived or assumption: one or two sentences explaining how the billing date, amount and percentage were calculated from the quoted text, naming any other clause used (e.g. the signing date from § 1)'
                  }
                }
              }
            }
          }
        },
        totalAmount: {
          type: 'number',
          description: 'Total contract value (used as the Target reference in the UI)'
        },
        currency: {
          type: 'string',
          description: 'Contract currency (ISO 4217)'
        },
        totalAmountSource: {
          type: 'object',
          description: 'Where the total contract value is stated in the contract',
          required: ['documentName', 'section', 'quote'],
          properties: {
            documentName: { type: 'string',  description: 'File name of the document' },
            section:      { type: 'string',  description: 'Chapter / clause reference, e.g. "§ 5 Contract Price"' },
            page:         { type: 'integer', description: 'Page number (1-based), if known' },
            quote:        { type: 'string',  description: 'VERBATIM sentence stating the contract price' }
          }
        },
        confidence: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: 'Your confidence in the extracted data. Use low/medium only if you still have minor uncertainties.'
        }
      }
    }
  }
];

/**
 * Ensures every milestone carries a well-formed `source` object.
 * If the model omitted the citation, the milestone is flagged as an
 * unverified assumption instead of silently showing no source.
 */
function normalizeSource(src) {
  const s = (src && typeof src === 'object') ? src : {};
  const basis = ['explicit', 'derived', 'assumption'].includes(s.basis) ? s.basis : 'assumption';
  const page  = Number.isInteger(s.page) ? s.page : (parseInt(s.page, 10) || null);
  return {
    documentName: String(s.documentName || ''),
    section:      String(s.section || 'not found'),
    page,
    quote:        String(s.quote || ''),
    basis,
    derivation:   String(s.derivation || (src ? '' : 'The model did not return a contract reference for this milestone — verify manually.')),
  };
}

/**
 * Converts a propose_milestones tool call into { milestones, target }.
 * Carries over the user-edit audit trail from the previous proposal so
 * manual changes stay visible after the model re-proposes.
 */
function normalizeProposal(toolInput, previousMilestones) {
  const rawMs = toolInput.milestones || [];
  const prev  = new Map((previousMilestones || []).map(m => [m.milestoneNumber, m]));
  const milestones = rawMs.map(m => ({
    ...m,
    billingDocumentType: 'FAZ',
    source:    normalizeSource(m.source),
    userEdits: prev.get(m.milestoneNumber)?.userEdits || [],
  }));
  const target = {
    amount:     Number(toolInput.totalAmount || 0),
    currency:   toolInput.currency || (rawMs[0]?.currency ?? 'EUR'),
    percentage: 100,
    source:     toolInput.totalAmountSource ? normalizeSource({ basis: 'explicit', ...toolInput.totalAmountSource }) : null,
  };
  const missing = milestones.filter(m => !m.source.quote).length;
  return { milestones, target, missing };
}

module.exports = { TOOLS, normalizeSource, normalizeProposal };
