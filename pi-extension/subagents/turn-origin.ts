import type { AskUserQuestionDetails } from "./lead-question.ts";
import { messageDigest, userMessageDigest } from "./miniapp-conversation.ts";

/** Marks kept at most: they go at the settles below; this only caps a burst. */
const MARKS_MAX = 20;
type Delivered = { role?: string; content?: unknown; toolName?: string; details?: unknown } | undefined;

/**
 * TG-10 / rv-73: whether the lead's turn was asked from Telegram or the Mini App, so its reply goes (lead-reply `asked`).
 * Each remote input is bound to the one delivery Pi takes in for it; when unsure, it never counts.
 * - `sent`: flock hands Pi a text Telegram or the app sent (a text, a steer, a launch request): a mark, by digest.
 * - `input`: Pi's `input` event. One from an extension (flock's sendUserMessage) with a mark's text binds it; the same
 *   text from anywhere else while a mark waits drops it (which delivery is whose is unknown).
 * - `delivered`: Pi's `message_start`. A user message with a bound mark's text makes the turn asked and takes the mark;
 *   so does the result of the lead's own question answered from Telegram or the app (ask_user_question's `via`).
 * - `settled`: the turn ended; whether it was asked. With nothing queued, a bound mark not delivered never will be (Esc
 *   cleared it, or an input handler took it): dropped. An unbound one gets one more settle to see its input (Pi defers
 *   a prompt sent while a run settles), then it is dropped too.
 * In memory only: after a reload a turn's origin is unknown, and its reply isn't sent.
 */
export class TurnOrigin {
  private marks: Array<{ digest: string; bound: boolean; settles: number }> = [];
  private settles = 0;
  private asked = false;

  sent(text: string): void {
    this.marks.push({ digest: messageDigest(text), bound: false, settles: this.settles });
    if (this.marks.length > MARKS_MAX) this.marks.shift();
  }

  input(text: string, source: string): void {
    const digest = messageDigest(text);
    const ambiguous = source !== "extension" || this.marks.some((mark) => mark.bound && mark.digest === digest);
    const mine = ambiguous ? undefined : this.marks.find((mark) => !mark.bound && mark.digest === digest);
    if (mine) mine.bound = true;
    else this.marks = this.marks.filter((mark) => mark.digest !== digest);
  }

  delivered(message: Delivered): void {
    if (message?.role === "toolResult" && message.toolName === "ask_user_question" && (message.details as AskUserQuestionDetails | undefined)?.via) {
      this.asked = true;
      return;
    }
    const digest = userMessageDigest(message);
    const at = digest === undefined ? -1 : this.marks.findIndex((mark) => mark.bound && mark.digest === digest);
    if (at < 0) return;
    this.marks.splice(at, 1);
    this.asked = true;
  }

  settled(queued: boolean): boolean {
    const asked = this.asked;
    this.asked = false;
    this.marks = this.marks.filter((mark) => (mark.bound ? queued : mark.settles === this.settles));
    this.settles++;
    return asked;
  }
}
