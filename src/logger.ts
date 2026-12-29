import { maskPhone } from "./domain/phone.js";

/** Every log line goes through here so phone numbers are never written out. */
export const maskLine = (message: string): string =>
  message.replace(/\+?\d{10,15}/g, (number) => maskPhone(number));

export const log = (message: string): void => console.error(`[log] ${maskLine(message)}`);
