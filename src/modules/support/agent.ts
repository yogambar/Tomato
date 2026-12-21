import { config } from '../../config.js';
import { logger } from '../../logger.js';
import {
  executeSupportTool,
  SUPPORT_TOOL_DEFINITIONS,
  toolClassifyDelayReason,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderEta,
  type DelayClassification,
  type ToolCallRecord,
} from './tools.js';

export interface SupportAnswer {
  order_id: string;
  question: string;
  answer: string;
  order_status: string;
  eta_minutes: number | null;
  delay_classification: DelayClassification;
  provider: 'gemini' | 'openai' | 'deterministic-tools';
  tool_calls: ToolCallRecord[];
}

const SYSTEM_PROMPT = `You are Tomato Live's factual customer support assistant.
Rules:
1. ALWAYS call the provided tools to inspect real order data before answering.
2. NEVER invent, guess, or alter an order status, ETA, or rider detail.
3. Quote the exact order status from get_order_status.
4. Clearly explain any delay using classify_delay_reason evidence.
5. Keep the answer concise, helpful, and grounded strictly in tool results.`;

async function runDeterministicToolAgent(
  orderId: string,
  question: string,
): Promise<SupportAnswer> {
  const toolCalls: ToolCallRecord[] = [];

  const statusData = await toolGetOrderStatus(orderId);
  toolCalls.push({ tool: 'get_order_status', args: { order_id: orderId }, result: statusData });

  const riderData = await toolGetRiderEta(orderId);
  toolCalls.push({ tool: 'get_rider_eta', args: { order_id: orderId }, result: riderData });

  const timelineData = await toolGetOrderTimeline(orderId);
  toolCalls.push({ tool: 'get_order_timeline', args: { order_id: orderId }, result: timelineData });

  const delayData = await toolClassifyDelayReason(orderId);
  toolCalls.push({ tool: 'classify_delay_reason', args: { order_id: orderId }, result: delayData });

  const etaPart =
    statusData.status === 'DELIVERED' || statusData.status === 'CANCELLED'
      ? ''
      : riderData.eta_minutes !== null
        ? ` Estimated arrival is ${riderData.eta_minutes} minutes.`
        : '';

  const riderPart = riderData.assigned
    ? riderData.rider_location
      ? ` Rider ${riderData.rider_id} is ${riderData.rider_online ? 'online' : 'last seen'} at (${riderData.rider_location.lat.toFixed(4)}, ${riderData.rider_location.lng.toFixed(4)})${riderData.distance_remaining_km !== null ? ` with ${riderData.distance_remaining_km} km remaining` : ''}.`
      : ` Rider ${riderData.rider_id} is assigned, awaiting next GPS ping.`
    : statusData.status === 'READY'
      ? ' No rider has accepted the order yet.'
      : '';

  const lowerQ = question.toLowerCase();
  const askingWhyLate =
    lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('why') || lowerQ.includes('slow');

  let answer = `Your order (${orderId}) is currently in status ${statusData.status} (payment: ${statusData.payment_status}).${riderPart}${etaPart}`;
  if (askingWhyLate || delayData.is_late || delayData.category !== 'ON_TIME') {
    answer += ` Delay assessment [${delayData.category}]: ${delayData.summary}`;
  } else {
    answer += ' Everything is currently on track.';
  }

  return {
    order_id: orderId,
    question,
    answer,
    order_status: statusData.status,
    eta_minutes: riderData.eta_minutes ?? statusData.eta_minutes,
    delay_classification: delayData,
    provider: 'deterministic-tools',
    tool_calls: toolCalls,
  };
}

async function runGeminiToolAgent(
  orderId: string,
  question: string,
): Promise<SupportAnswer> {
  const apiKey = config.GEMINI_API_KEY!;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${config.GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const contents: Array<Record<string, unknown>> = [
    {
      role: 'user',
      parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
    },
  ];

  const toolCalls: ToolCallRecord[] = [];
  const tools = [
    {
      functionDeclarations: SUPPORT_TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    },
  ];

  let finalAnswer = '';
  for (let step = 0; step < 5; step += 1) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        tools,
        toolConfig: { functionCallingConfig: { mode: step === 0 ? 'ANY' : 'AUTO' } },
      }),
    });

    if (!res.ok) {
      throw new Error(`Gemini API returned ${res.status}`);
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: { order_id?: string } };
          }>;
        };
      }>;
    };

    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      finalAnswer = parts.map((p) => p.text ?? '').join('').trim();
      break;
    }

    contents.push({ role: 'model', parts });
    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const name = part.functionCall!.name;
      // Always scope tool call to the authorized orderId
      const result = await executeSupportTool(name, orderId);
      toolCalls.push({ tool: name, args: { order_id: orderId }, result });
      responseParts.push({
        functionResponse: {
          name,
          response: { result },
        },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  const [statusData, riderData, delayData] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetRiderEta(orderId),
    toolClassifyDelayReason(orderId),
  ]);

  if (!finalAnswer) {
    return runDeterministicToolAgent(orderId, question);
  }

  return {
    order_id: orderId,
    question,
    answer: finalAnswer,
    order_status: statusData.status,
    eta_minutes: riderData.eta_minutes ?? statusData.eta_minutes,
    delay_classification: delayData,
    provider: 'gemini',
    tool_calls: toolCalls,
  };
}

async function runOpenAIToolAgent(
  orderId: string,
  question: string,
): Promise<SupportAnswer> {
  const apiKey = config.OPENAI_API_KEY!;
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `Order ID: ${orderId}\nCustomer question: ${question}` },
  ];

  const tools = SUPPORT_TOOL_DEFINITIONS.map((t) => ({
    type: 'function',
    function: t,
  }));

  const toolCalls: ToolCallRecord[] = [];
  let finalAnswer = '';

  for (let step = 0; step < 5; step += 1) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: config.OPENAI_MODEL,
        messages,
        tools,
        tool_choice: step === 0 ? 'required' : 'auto',
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenAI API returned ${res.status}`);
    }

    const payload = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = payload.choices?.[0]?.message;
    if (!msg) break;

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      finalAnswer = (msg.content ?? '').trim();
      break;
    }

    messages.push(msg);
    for (const tc of msg.tool_calls) {
      const result = await executeSupportTool(tc.function.name, orderId);
      toolCalls.push({ tool: tc.function.name, args: { order_id: orderId }, result });
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }
  }

  const [statusData, riderData, delayData] = await Promise.all([
    toolGetOrderStatus(orderId),
    toolGetRiderEta(orderId),
    toolClassifyDelayReason(orderId),
  ]);

  if (!finalAnswer) {
    return runDeterministicToolAgent(orderId, question);
  }

  return {
    order_id: orderId,
    question,
    answer: finalAnswer,
    order_status: statusData.status,
    eta_minutes: riderData.eta_minutes ?? statusData.eta_minutes,
    delay_classification: delayData,
    provider: 'openai',
    tool_calls: toolCalls,
  };
}

export async function askSupportAgent(params: {
  orderId: string;
  question: string;
}): Promise<SupportAnswer> {
  const { orderId, question } = params;
  const provider = config.AI_PROVIDER;

  try {
    if ((provider === 'gemini' || provider === 'auto') && config.GEMINI_API_KEY) {
      return await runGeminiToolAgent(orderId, question);
    }
    if ((provider === 'openai' || provider === 'auto') && config.OPENAI_API_KEY) {
      return await runOpenAIToolAgent(orderId, question);
    }
  } catch (err) {
    logger.warn({ err, provider }, 'External LLM provider failed; falling back to deterministic tool engine');
  }

  return runDeterministicToolAgent(orderId, question);
}
