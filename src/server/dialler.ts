/** Places reminder calls through Twilio. Calls are never recorded. */
import type { Db } from "../db/client.js";

export interface CallsApi {
  create(params: {
    to: string;
    from: string;
    url: string;
    statusCallback: string;
    statusCallbackEvent: string[];
    timeout: number;
    timeLimit: number;
  }): Promise<{ sid: string }>;
}

export interface DiallerOptions {
  calls: CallsApi;
  from: string;
  publicUrl: string;
  maxCallSeconds: number;
}

export function createDialler(db: Db, options: DiallerOptions) {
  return async (reminderCallId: string): Promise<void> => {
    const call = await db.reminderCall.findFirstOrThrow({ where: { id: reminderCallId, status: "QUEUED" } });
    const query = `?call=${encodeURIComponent(call.id)}`;
    try {
      const { sid } = await options.calls.create({
        to: call.phone,
        from: options.from,
        url: `${options.publicUrl}/twilio/reminder${query}`,
        statusCallback: `${options.publicUrl}/twilio/reminder-status${query}`,
        statusCallbackEvent: ["completed"],
        timeout: 30,
        timeLimit: options.maxCallSeconds,
      });
      await db.reminderCall.updateMany({ where: { id: call.id, callSid: null }, data: { callSid: sid } });
    } catch (error) {
      await db.reminderCall.update({
        where: { id: call.id },
        data: { status: "ENDED", outcome: "FAILED", endedAt: new Date() },
      });
      throw error;
    }
  };
}
