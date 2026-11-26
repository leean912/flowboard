// Minimal Telegram Bot API client. The token is only ever put in the request URL, never logged.

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TgMessage {
  message_id: number;
  chat: TgChat;
  text?: string;
  reply_to_message?: TgMessage;
}

export interface TgCallbackQuery {
  id: string;
  data?: string;
  message?: TgMessage;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export type Button = { text: string; callback_data?: string; url?: string };
export type Keyboard = Button[][];

export class TelegramError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export class TelegramApi {
  /** Called after each message is sent (used to keep the local chat history). */
  onSent?: (msg: TgMessage, text: string, opts: { keyboard?: Keyboard; html?: boolean }) => void;

  constructor(private readonly token: string) {}

  async call<T>(method: string, body: object = {}, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      // TELEGRAM_API_BASE is only for testing against a fake Telegram server.
      res = await fetch(`${process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org'}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(20_000),
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError') throw err;
      throw new TelegramError("Couldn't reach Telegram. Check your network.");
    }
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number };
    if (!data.ok) throw new TelegramError(data.description ?? `Telegram error ${res.status}`, data.error_code ?? res.status);
    return data.result as T;
  }

  getMe() {
    return this.call<{ id: number; username: string; first_name: string }>('getMe');
  }

  /** Telegram caps messages at 4096 characters. */
  async sendMessage(chatId: number, text: string, opts: { keyboard?: Keyboard; html?: boolean; replyTo?: number } = {}) {
    const msg = await this.call<TgMessage>('sendMessage', {
      chat_id: chatId,
      text: text.length > 4000 ? `${text.slice(0, 3990)}\n…` : text,
      parse_mode: opts.html ? 'HTML' : undefined,
      reply_markup: opts.keyboard ? { inline_keyboard: opts.keyboard } : undefined,
      reply_parameters: opts.replyTo ? { message_id: opts.replyTo, allow_sending_without_reply: true } : undefined,
      link_preview_options: { is_disabled: true },
    });
    try {
      this.onSent?.(msg, text, opts);
    } catch {
      /* history is best effort */
    }
    return msg;
  }

  /** Removes a message's buttons (e.g. after one was pressed) and optionally replaces its text. */
  async finishButtons(chatId: number, messageId: number, text?: string, html = false) {
    if (text) {
      await this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: html ? 'HTML' : undefined }).catch(() => {});
    } else {
      await this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
  }

  answerCallback(id: string, text?: string) {
    return this.call('answerCallbackQuery', { callback_query_id: id, text }).catch(() => {});
  }

  typing(chatId: number) {
    return this.call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  }

  setCommands(commands: { command: string; description: string }[]) {
    return this.call('setMyCommands', { commands }).catch(() => {});
  }
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
