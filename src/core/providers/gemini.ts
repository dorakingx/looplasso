/**
 * Live provider: Google Gemini via @google/genai (generateContent + function calling).
 * SDK-internal retries are disabled (attempts: 1); the broker owns and counts retries.
 * The API key lives only in this object and is never placed in prompts or logs.
 */
import { GoogleGenAI, FunctionCallingConfigMode, type Content, type FunctionDeclaration, type Part } from '@google/genai';
import { LIMITS } from '../config.js';
import { TOOL_DECLARATIONS } from '../tools.js';
import type { ModelProvider, ModelTurnRequest, ModelTurnResponse, Msg } from '../broker.js';
import type { ToolName } from '../contract.js';

export const FINISH_DECLARATION: FunctionDeclaration = {
  name: 'finish',
  description: 'End your turn. status=done when you believe the contract is satisfied (the supervisor verifies independently), status=blocked when you cannot proceed.',
  parametersJsonSchema: {
    type: 'object',
    properties: { status: { type: 'string', enum: ['done', 'blocked'] }, note: { type: 'string', description: 'max 200 chars' } },
    required: ['status'],
  },
};

function toContents(history: Msg[]): Content[] {
  const out: Content[] = [];
  for (const m of history) {
    if (m.kind === 'user') out.push({ role: 'user', parts: [{ text: m.text }] });
    else if (m.kind === 'model') {
      if (m.raw) out.push(m.raw as Content);
      else out.push({ role: 'model', parts: m.calls.map((c) => ({ functionCall: { id: c.id, name: c.tool, args: (c.args ?? {}) as Record<string, unknown> } })) });
    } else {
      out.push({ role: 'user', parts: m.results.map((r): Part => ({ functionResponse: { id: r.id, name: r.tool, response: r.result } })) });
    }
  }
  return out;
}

export class GeminiProvider implements ModelProvider {
  readonly kind = 'live' as const;
  readonly name = 'gemini';
  /** Free tier for flash-lite is 15 RPM per project (observed 429 quota message); keep a margin. */
  readonly rpm = Number(process.env.LL_GEMINI_RPM ?? 14);
  private client: GoogleGenAI;

  constructor(
    apiKey: string,
    readonly model: string,
  ) {
    this.client = new GoogleGenAI({ apiKey, httpOptions: { timeout: LIMITS.modelCallTimeoutMs, retryOptions: { attempts: 1 } } });
  }

  async turn(req: ModelTurnRequest, signal: AbortSignal): Promise<ModelTurnResponse> {
    const decls: FunctionDeclaration[] = req.tools
      .filter((t): t is ToolName => t in TOOL_DECLARATIONS)
      .map((t) => ({ name: t, description: TOOL_DECLARATIONS[t].description, parametersJsonSchema: TOOL_DECLARATIONS[t].parameters }));
    decls.push(FINISH_DECLARATION);
    const resp = await this.client.models.generateContent({
      model: this.model,
      contents: toContents(req.history),
      config: {
        systemInstruction: req.system,
        tools: [{ functionDeclarations: decls }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
        maxOutputTokens: req.maxOutputTokens,
        temperature: 0.2,
        abortSignal: signal,
      },
    });
    const cand = resp.candidates?.[0];
    const calls = (resp.functionCalls ?? []).map((fc, i) => ({ id: fc.id ?? `call_${Date.now()}_${i}`, tool: fc.name ?? '', args: fc.args ?? {} }));
    const u = resp.usageMetadata;
    const usage =
      u && typeof u.promptTokenCount === 'number'
        ? { input: u.promptTokenCount, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) }
        : null;
    // Preserve the model's own content (incl. thought signatures) so multi-turn function calling stays valid.
    // If the model omitted call ids, inject ours so responses can be matched.
    let raw: Content | undefined = cand?.content;
    if (raw?.parts) {
      let k = 0;
      raw = { ...raw, parts: raw.parts.map((p) => (p.functionCall ? { ...p, functionCall: { ...p.functionCall, id: calls[k++]?.id } } : p)) };
    }
    const text = cand?.content?.parts?.filter((p) => p.text && !p.thought).map((p) => p.text).join(' ').trim() || undefined;
    return { calls, text, raw, usage, finishReason: cand?.finishReason };
  }
}
