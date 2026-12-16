// Copied from meddic-eagle supabase/functions/_shared/meddpicc-rubric.ts (the source of truth); keep in sync.
const NOT_ASSESSED = "Not assessed yet.";
const MEDDPICC_RUBRIC = {
  M: {
    label: "Metrics",
    question: "Do we know, in numbers, what the customer will gain?",
    levels: [
      NOT_ASSESSED,
      "No business outcome discussed, or the customer cannot say why they would buy.",
      'General benefits only ("save time", "more efficient"), no numbers.',
      "The customer has named the KPIs that would change and roughly by how much.",
      "Quantified with the champion: baseline, target and value in euros agreed.",
      "Business case validated by the economic buyer or finance, in writing, and used to measure success."
    ]
  },
  E: {
    label: "Economic Buyer",
    question: "Do we know and reach the person who can release the money?",
    levels: [
      NOT_ASSESSED,
      "Unknown who releases the budget, or our contact claims to decide but clearly cannot.",
      "A likely economic buyer is named by title only; we have no contact.",
      "Economic buyer named and their budget authority confirmed by the champion; no meeting yet.",
      "We have met the economic buyer, who confirmed priority, budget and timeline.",
      "The economic buyer sponsors the case, has committed to a decision date and is reachable directly."
    ]
  },
  DC: {
    label: "Decision Criteria",
    question: "Do we know how they will choose, and do the criteria favor us?",
    levels: [
      NOT_ASSESSED,
      "Unknown how they will choose.",
      "Generic wishes or a feature list, no priorities.",
      "Main business, technical and commercial criteria known from at least one stakeholder.",
      "Criteria confirmed and prioritized with the buying group; we know where we stand on each.",
      "Criteria written down (RFP, scorecard) and shaped toward our strengths."
    ]
  },
  DP: {
    label: "Decision Process",
    question: "Do we know the steps, people and dates from evaluation to decision?",
    levels: [
      NOT_ASSESSED,
      "Unknown how the decision is made.",
      'Only a rough idea ("the board decides in spring").',
      "Steps and people identified (evaluation, approval, sign-off) and a target date known.",
      "Process confirmed by the champion and economic buyer, with a date per step; next step booked.",
      "Mutual action plan agreed in writing with the customer and on schedule."
    ]
  },
  PP: {
    label: "Paper Process",
    question: "Do we know how the contract gets signed, and how long it takes?",
    levels: [
      NOT_ASSESSED,
      "Unknown how a contract gets signed.",
      "We know procurement or legal is involved, nothing more.",
      "Steps identified: procurement, legal, security or IT review, signatory, contract template.",
      "Steps, people and lead times confirmed; contract basis agreed; procurement contacted.",
      "Paper process running on a dated plan with no open blockers (legal, security, PO)."
    ]
  },
  I: {
    label: "Identified Pain",
    question: "Is there a confirmed, costly problem the customer must solve?",
    levels: [
      NOT_ASSESSED,
      "No pain found, or the pain is our assumption.",
      "Pain mentioned in general terms by one person.",
      "Specific pain confirmed by the customer, with its cause and who it hurts.",
      "Pain quantified (money, time or risk), cost of inaction understood, shared by several stakeholders.",
      "Pain owned by the economic buyer, tied to a strategic priority or deadline; cost of doing nothing agreed."
    ]
  },
  C: {
    label: "Champion",
    question: "Is there someone with influence who sells for us when we are not in the room?",
    levels: [
      NOT_ASSESSED,
      "No champion, or our contact has no influence or works against us.",
      "A friendly contact who shares information but has not acted for us.",
      "Potential champion: has influence and a personal win, not yet tested.",
      "Tested champion: has acted for us at a cost to themselves (got us to the economic buyer, shared internal information, pushed the process).",
      "Proven champion: has access to the economic buyer, sells us internally and drives the plan with us."
    ]
  },
  CO: {
    label: "Competition",
    question: "Where do we stand against the alternatives (competitors, in-house, doing nothing)?",
    levels: [
      "Not assessed yet. Knowing nothing about competition is not a 3.",
      "A competitor is preferred or incumbent, the customer leans to them, or we are clearly the underdog.",
      "Competitors are in play and we are not ahead, or we do not know if we are.",
      "Alternatives known and we are roughly even; our differentiation against each is clear.",
      "We are the preferred option, confirmed by the champion.",
      "We are the only vendor, or the customer has confirmed choosing us."
    ]
  },
  URGENCY: {
    label: "Urgency",
    question: "What happens if the decision slips?",
    levels: [
      NOT_ASSESSED,
      "No time pressure; a nice to have.",
      "Wanted at some point, no date.",
      "A target date exists, but nothing happens if it slips.",
      "Date tied to a business event (budget year, contract end, go-live) with a cost if it slips.",
      "Hard deadline owned by the economic buyer; missing it hurts a strategic goal."
    ]
  }
};
function rubricLevel(key, score) {
  return MEDDPICC_RUBRIC[key]?.levels[Math.round(score)] ?? "";
}
function rubricPromptText(keys = Object.keys(MEDDPICC_RUBRIC)) {
  return keys.filter((k) => MEDDPICC_RUBRIC[k]).map((k) => {
    const r = MEDDPICC_RUBRIC[k];
    const lines = r.levels.map((t, n) => `  ${n} = ${t}`).join("\n");
    return `${k} ${r.label}: ${r.question}
${lines}`;
  }).join("\n\n");
}
export {
  MEDDPICC_RUBRIC,
  rubricLevel,
  rubricPromptText
};
