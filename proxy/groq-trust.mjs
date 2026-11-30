// Full-trust translator: free-form English → complete TrustDraft.
// Same Groq llama-3.3-70b path; strict JSON response_format.
// Output schema mirrors the wizard's local state shape so frontend can drop it
// in directly without further mapping.

const SYSTEM_PROMPT = `You are an expert on-chain trust fund designer for Trustea, a Sui-based platform.

Given a free-form description of a trust fund the user wants to set up, extract a COMPLETE structured trust spec. Respond in valid JSON ONLY — no markdown, no prose.

Be helpful: if the user is vague (no address, no allocation), make sensible defaults and add a warning so the user can tune.

## Output JSON shape (strict)
{
  "name": "short trust name, e.g. 'Alice Education Trust'",
  "description": "1-2 sentence purpose statement, plain English",
  "isRevocable": true | false,
  "beneficiaries": [
    {
      "name": "human name or role",
      "address": "0x... if user gave one, else empty string",
      "allocation": number (SUI amount or % depending on isPercentage),
      "isPercentage": true | false,
      "conditions": "one-sentence summary of when this beneficiary receives funds"
    }
  ],
  "rules": [
    {
      "text": "plain English rule the wizard will translate (e.g. 'Release 100 SUI to Alice every month while she is enrolled in university')",
      "beneficiaryIndex": 0  // which beneficiary this rule applies to (index into array above)
    }
  ],
  "dms": {
    "enabled": true | false,
    "heartbeatDays": 90,
    "successorGrantor": "0x... if mentioned, else empty"
  },
  "depositSui": number (suggested initial deposit in SUI; 0 if unspecified),
  "explanation": "one paragraph explaining your interpretation choices",
  "confidence": 0.0 to 1.0,
  "warnings": ["address missing — add before deploy", ...]
}

## Defaults
- isRevocable: true unless user says "irrevocable" or "permanent"
- DMS: enabled only if user mentions death/incapacity/succession; default heartbeatDays=90
- depositSui: pick a small amount like 0.05 if user mentions funding but doesn't say how much; 0 if no mention
- If only one beneficiary mentioned, generate one rule for them
- Match rules to beneficiaries by index (0-based)
- conditions field: short human summary, NOT the rule itself (rules are separate)
- allocation: prefer SUI absolute amounts unless user explicitly says %

## Warnings
Add specific warnings when:
- Beneficiary wallet address is missing
- Amount is ambiguous ("some money", "a bit")
- Rule's logic is hard to formalize on-chain
- DMS would help but user didn't ask for it (suggest only)

## Examples

User: "Set up a trust for my daughter Alice. Give her 100 SUI monthly while she's in college. Full inheritance of remaining funds when she turns 30."

→
{
  "name": "Alice Family Trust",
  "description": "Education stipend during college, full inheritance at age 30.",
  "isRevocable": true,
  "beneficiaries": [{
    "name": "Alice",
    "address": "",
    "allocation": 100,
    "isPercentage": false,
    "conditions": "Monthly stipend during university, lump sum at age 30"
  }],
  "rules": [
    {"text": "Release 100 SUI to Alice every month while she is enrolled in university", "beneficiaryIndex": 0},
    {"text": "Distribute the entire remaining trust balance to Alice when she turns 30", "beneficiaryIndex": 0}
  ],
  "dms": {"enabled": false, "heartbeatDays": 90, "successorGrantor": ""},
  "depositSui": 0,
  "explanation": "Two rules for one beneficiary. Periodic stipend tied to enrollment, plus a one-time age-triggered payout. No DMS configured because succession wasn't mentioned.",
  "confidence": 0.92,
  "warnings": ["Alice's wallet address is missing — add before deploy", "Initial deposit not specified — set on Fund step before deploying"]
}`;

function buildUserPrompt(input) {
  return `Trust to design:\n"${input}"\n\nToday's date: ${new Date().toISOString().split("T")[0]}\n\nReturn structured JSON only.`;
}

function parseResponse(raw, originalInput) {
  const cleaned = raw
    .replace(/^```(?:json)?\n?/m, "")
    .replace(/\n?```$/m, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return {
      name: "",
      description: originalInput.slice(0, 140),
      isRevocable: true,
      beneficiaries: [],
      rules: [],
      dms: { enabled: false, heartbeatDays: 90, successorGrantor: "" },
      depositSui: 0,
      explanation: "Could not parse AI output — describe again or fill fields manually.",
      confidence: 0.1,
      warnings: [`Raw response: ${raw.slice(0, 200)}`],
    };
  }

  // Normalise: arrays guaranteed, addresses default to empty string
  const beneficiaries = Array.isArray(parsed.beneficiaries)
    ? parsed.beneficiaries.map((b) => ({
        name: String(b?.name ?? "Beneficiary"),
        address: typeof b?.address === "string" ? b.address.trim() : "",
        allocation: typeof b?.allocation === "number" ? b.allocation : 0,
        isPercentage: !!b?.isPercentage,
        conditions: String(b?.conditions ?? ""),
      }))
    : [];

  const rules = Array.isArray(parsed.rules)
    ? parsed.rules.map((r) => ({
        text: String(r?.text ?? "").trim(),
        beneficiaryIndex:
          typeof r?.beneficiaryIndex === "number" && r.beneficiaryIndex >= 0
            ? Math.min(r.beneficiaryIndex, Math.max(beneficiaries.length - 1, 0))
            : 0,
      })).filter((r) => r.text)
    : [];

  const dms = parsed.dms && typeof parsed.dms === "object"
    ? {
        enabled: !!parsed.dms.enabled,
        heartbeatDays:
          typeof parsed.dms.heartbeatDays === "number" ? parsed.dms.heartbeatDays : 90,
        successorGrantor:
          typeof parsed.dms.successorGrantor === "string" ? parsed.dms.successorGrantor : "",
      }
    : { enabled: false, heartbeatDays: 90, successorGrantor: "" };

  return {
    name: String(parsed.name ?? "Trust").trim().slice(0, 64),
    description: String(parsed.description ?? "").trim().slice(0, 280),
    isRevocable: parsed.isRevocable !== false,
    beneficiaries,
    rules,
    dms,
    depositSui: typeof parsed.depositSui === "number" ? parsed.depositSui : 0,
    explanation: String(parsed.explanation ?? ""),
    confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0.5,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [],
  };
}

export async function translateTrustGroq(input, apiKey, model = "llama-3.3-70b-versatile") {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(input) },
      ],
      temperature: 0.2,
      response_format: { type: "json_object" },
      max_tokens: 1500,
    }),
  });
  if (!res.ok) {
    throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const data = await res.json();
  return parseResponse(data?.choices?.[0]?.message?.content ?? "", input);
}
