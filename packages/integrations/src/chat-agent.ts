import Anthropic from "@anthropic-ai/sdk";

/**
 * Modelo de lenguaje para el agente de WhatsApp. Corre el bucle de herramientas en nuestro
 * worker (las herramientas tocan la base del hotel): pide respuesta, ejecuta las herramientas que
 * el modelo pida y vuelve a preguntar, hasta que contesta con texto.
 */

export type ChatTool = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ChatTurn = { role: "user" | "assistant"; text: string };
export type ChatToolCall = { name: string; input: unknown; result: string; isError: boolean };
export type ChatRunResult = {
  /** Lo que hay que mandarle al huésped (vacío si el modelo no dijo nada). */
  text: string;
  toolCalls: ChatToolCall[];
  stopReason: string;
  usage: { inputTokens: number; outputTokens: number };
};
export type ChatRunInput = {
  /** Instrucciones fijas (se cachean): capa base + información del hotel. */
  system: string;
  /** Datos que cambian en cada respuesta (fecha, huésped). Van después de lo cacheado. */
  context: string;
  history: ChatTurn[];
  tools: ChatTool[];
  execute(name: string, input: unknown): Promise<{ result: string; isError?: boolean }>;
  maxSteps?: number;
};

export interface ChatAgentLlm {
  readonly configured: boolean;
  run(input: ChatRunInput): Promise<ChatRunResult>;
}

/** Une turnos seguidos del mismo rol y asegura que la conversación arranque con el huésped. */
export function normalizeHistory(history: ChatTurn[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const t of history) {
    if (!t.text.trim()) continue;
    const last = out.at(-1);
    if (last && last.role === t.role) last.text = `${last.text}\n${t.text}`;
    else out.push({ ...t });
  }
  while (out[0]?.role === "assistant") out.shift();
  return out;
}

export class ClaudeChatAgent implements ChatAgentLlm {
  readonly configured = true;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    private readonly model = "claude-opus-5-5",
    private readonly effort: "low" | "medium" | "high" = "low",
  ) {
    this.client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2 });
  }

  async run(input: ChatRunInput): Promise<ChatRunResult> {
    const tools: Anthropic.Beta.BetaTool[] = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    }));
    const messages: Anthropic.Beta.BetaMessageParam[] = normalizeHistory(input.history).map((t) => ({ role: t.role, content: t.text }));
    if (messages.length === 0 || messages.at(-1)?.role !== "user") {
      return { text: "", toolCalls: [], stopReason: "no_user_message", usage: { inputTokens: 0, outputTokens: 0 } };
    }
    const toolCalls: ChatToolCall[] = [];
    const usage = { inputTokens: 0, outputTokens: 0 };
    const maxSteps = input.maxSteps ?? 6;
    for (let step = 0; step < maxSteps; step++) {
      const response = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 4000,
        betas: ["server-side-fallback-2026-07-01"],
        // Si el modelo declina por sus filtros de seguridad, la API reintenta con otro modelo.
        fallbacks: "default",
        output_config: { effort: this.effort },
        system: [
          { type: "text", text: input.system, cache_control: { type: "ephemeral" } },
          { type: "text", text: input.context },
        ],
        tools,
        messages,
      });
      usage.inputTokens += response.usage.input_tokens;
      usage.outputTokens += response.usage.output_tokens;
      const text = response.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();

      if (response.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: response.content });
        continue;
      }
      if (response.stop_reason !== "tool_use") {
        return { text: response.stop_reason === "refusal" ? "" : text, toolCalls, stopReason: response.stop_reason ?? "end_turn", usage };
      }
      messages.push({ role: "assistant", content: response.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        let out: { result: string; isError?: boolean };
        try {
          out = await input.execute(block.name, block.input);
        } catch (err) {
          out = { result: `Error interno: ${(err as Error).message}`.slice(0, 500), isError: true };
        }
        toolCalls.push({ name: block.name, input: block.input, result: out.result, isError: Boolean(out.isError) });
        results.push({ type: "tool_result", tool_use_id: block.id, content: out.result, is_error: out.isError ?? false });
      }
      messages.push({ role: "user", content: results });
    }
    return { text: "", toolCalls, stopReason: "max_steps", usage };
  }
}

/**
 * Para tests y desarrollo: responde con un guion. Cada paso puede pedir herramientas o contestar.
 * Sin guion, no contesta (como un agente sin configurar).
 */
export class ScriptedChatAgent implements ChatAgentLlm {
  readonly calls: ChatRunInput[] = [];
  constructor(
    private readonly script: ((input: ChatRunInput) => { tools?: { name: string; input: unknown }[]; text?: string }[]) | null = null,
    readonly configured = script !== null,
  ) {}

  async run(input: ChatRunInput): Promise<ChatRunResult> {
    this.calls.push(input);
    const steps = this.script?.(input) ?? [];
    const toolCalls: ChatToolCall[] = [];
    let text = "";
    for (const s of steps) {
      for (const t of s.tools ?? []) {
        const out = await input.execute(t.name, t.input);
        toolCalls.push({ name: t.name, input: t.input, result: out.result, isError: Boolean(out.isError) });
      }
      if (s.text) text = s.text;
    }
    return { text, toolCalls, stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
