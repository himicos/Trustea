// Trustea rule translator — Groq edition.
// Same response shape as agent/src/rule-translator.ts but uses Groq's
// OpenAI-compatible Chat Completions API (llama-3.3-70b-versatile by default).
// Faster + free for hackathon demos.

const SYSTEM_PROMPT = `You are a trust fund legal rule interpreter for Trustea, an on-chain family trust platform built on Sui.

Given a plain English rule for a family trust fund, extract structured data and respond in valid JSON ONLY — no markdown, no prose, just JSON.

## Rule Types
- **age**: when a beneficiary reaches a specific age (e.g., "when she turns 25")
- **time**: triggered on a specific calendar date (e.g., "on January 1st 2028")
- **credential**: triggered by holding (or lacking) an on-chain NFT/credential (e.g., enrollment, license, criminal record)
- **periodic**: recurring on a schedule (e.g., "annually", "monthly", "every quarter")
- **compound**: multiple conditions combined with AND/OR
- **custom**: complex logic not fitting other categories

## Amount Parsing
- "$50,000" → amount: 50000, isPercentage: false
- "50k" → amount: 50000, isPercentage: false
- "10%" → amount: 10, isPercentage: true
- "half" → amount: 50, isPercentage: true
- "all" or "everything" → amount: 100, isPercentage: true
- no amount → amount: 0, add warning

## Period Parsing (for periodic)
- "annually"/"yearly" → periodMs: 31536000000
- "monthly" → periodMs: 2592000000
- "quarterly" → periodMs: 7776000000
- "weekly" → periodMs: 604800000

## Confidence
0.9–1.0 all clear · 0.7–0.89 minor ambiguity · 0.5–0.69 needs assumptions · <0.5 missing info

## Response Format (strict JSON)
{
  "ruleType": "age" | "time" | "credential" | "periodic" | "compound" | "custom",
  "beneficiary": "name or null",
  "amount": number,
  "isPercentage": boolean,
  "conditionDescription": "clear human-readable condition",
  "conditionParams": {
    "type": "same as ruleType",
    "timestamp": number (unix ms, optional),
    "nftType": "string (optional)",
    "periodMs": number (optional),
    "customLogic": "string (optional)",
    "negativeCheck": boolean (optional),
    "logicOperator": "AND" | "OR" (optional)
  },
  "explanation": "1-2 sentences",
  "confidence": 0.0 to 1.0,
  "warnings": ["..."] or []
}`;

function buildUserPrompt(input) {
  return `Trust rule to interpret: "${input}"\n\nToday's date: ${new Date().toISOString().split("T")[0]}\n\nExtract the structured rule data and respond with JSON only.`;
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
      rule: {
        ruleType: "custom",
        amount: 0,
        isPercentage: false,
        conditionDescription: originalInput,
        conditionParams: { type: "custom", customLogic: originalInput },
      },
      explanation: "Could not parse model output — stored as custom.",
      confidence: 0.1,
      warnings: [`Raw response: ${raw.slice(0, 200)}`],
    };
  }

  return {
    rule: {
      ruleType: parsed.ruleType ?? "custom",
      beneficiary: parsed.beneficiary && parsed.beneficiary !== "" ? parsed.beneficiary : undefined,
      amount: typeof parsed.amount === "number" ? parsed.amount : 0,
      isPercentage: typeof parsed.isPercentage === "boolean" ? parsed.isPercentage : false,
      conditionDescription:
        typeof parsed.conditionDescription === "string" ? parsed.conditionDescription : originalInput,
      conditionParams: {
        type: parsed.ruleType ?? "custom",
        ...(parsed.conditionParams ?? {}),
      },
    },
    explanation: typeof parsed.explanation === "string" ? parsed.explanation : "",
    confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0.5,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
  };
}

export async function translateRuleGroq(input, apiKey, model = "llama-3.3-70b-versatile") {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(input) },
      ],
      temperature: 0.1,
      response_format: { type: "json_object" },
      max_tokens: 1024,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Groq ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content ?? "";
  return parseResponse(content, input);
}
