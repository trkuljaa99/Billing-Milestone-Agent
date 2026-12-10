using { sap } from '@sap/cds/common';

@path: '/api'
@requires: 'BillingUser'
service AgentService {

  /** Where in the contract a milestone (or the contract total) comes from. */
  type ContractSource {
    documentName : String;
    section      : String;   // e.g. "§ 7.2 Terms of Payment"
    page         : Integer;
    quote        : String;   // verbatim contract text
    basis        : String;   // explicit | derived | assumption
    derivation   : String;   // how the value was calculated, if not explicit
  }

  /** Audit trail of manual changes made in the milestone table. */
  type UserEdit {
    field    : String;
    oldValue : String;
    newValue : String;
    at       : String;
  }

  /**
   * Handles all chat turns after the initial document upload.
   * The initial upload is handled by a custom Express route /api/upload.
   */
  action chat(
    sessionId : String,
    message   : String
  ) returns {
    sessionId  : String;
    reply      : String;
    milestones : array of {
      milestoneNumber : Integer;
      billingDate     : String;
      amount          : Decimal(16,2);
      percentage      : Decimal(5,2);
      currency        : String;
      description     : String;
      billingDocumentType : String;
      source          : ContractSource;
      userEdits       : array of UserEdit;
    };
    target : {
      amount     : Decimal(16,2);
      currency   : String;
      percentage : Decimal(5,2);
      source     : ContractSource;
    };
    status     : String;
    suggestion : array of {
      milestoneNumber : Integer;
      suggestedDate   : String;
      suggestedAmount : Decimal(16,2);
      description     : String;
      changeReason    : String;
      billingDocumentType : String;
    };
    explanation      : String;
    financialSavings : {
      amount    : Decimal(16,2);
      currency  : String;
      reasoning : String;
    };
  };

  /**
   * Triggers creation of confirmed milestones in SAP S/4HANA.
   * Called after the user reviews and confirms the milestone table.
   */
  action createInSAP(
    sessionId : String
  ) returns {
    success    : Boolean;
    message    : String;
    created    : Integer;
    billingPlan: String;
  };

  /**
   * Predicts payment delay risk for each milestone in the current session
   * using historical billing plans with similar contract values as context.
   */
  action predictDelayRisk(
    sessionId : String
  ) returns {
    sessionId : String;
    risks     : array of {
      milestoneNumber : Integer;
      description     : String;
      riskLevel       : String;
      reasoning       : String;
    };
    summary   : String;
  };

  /**
   * Suggests an optimized billing plan structure based on historical data
   * and cash flow best practices. Total contract value is preserved.
   */
  action suggestOptimization(
    sessionId : String
  ) returns {
    sessionId   : String;
    suggestion  : array of {
      milestoneNumber : Integer;
      suggestedDate   : String;
      suggestedAmount : Decimal(16,2);
      percentage      : Decimal(5,2);
      description     : String;
      changeReason    : String;
    };
    explanation       : String;
    financialSavings  : {
      amount    : Decimal(16,2);
      currency  : String;
      reasoning : String;
    };
    target : {
      amount     : Decimal(16,2);
      currency   : String;
      percentage : Decimal(5,2);
    };
  };
  /**
   * Silently updates a single editable field on a milestone in the session.
   * Called from the inline table editor — no AI round-trip.
   */
  action updateMilestone(
    sessionId       : String,
    milestoneNumber : Integer,
    field           : String,
    value           : String
  ) returns {
    success         : Boolean;
    milestoneNumber : Integer;
    field           : String;
    newValue        : String;
  };
}
