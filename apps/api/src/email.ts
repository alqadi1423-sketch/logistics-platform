import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

/**
 * SMTP email sender on Node built-ins only (G-17) — no dependency.
 * Supports implicit TLS (port 465 style), STARTTLS upgrade, and
 * AUTH LOGIN. This is the delivery channel for password-reset /
 * email-verification mail once the integrator wires it to the auth
 * outbox; the transport is injectable for tests.
 *
 * Credentials come from config/env (SMTP_*) and are never logged or
 * included in error messages. Server replies are truncated in
 * errors and never contain our password (we only send it base64
 * after the AUTH prompts).
 */

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS from connect (usually port 465). */
  secure: boolean;
  /** Upgrade with STARTTLS when the server advertises it (port 587). */
  starttls: boolean;
  user: string | null;
  pass: string | null;
  /** Envelope/header From, e.g. "Logistics <no-reply@example.com>". */
  from: string;
  timeoutMs?: number;
  /** EHLO name; defaults to "localhost". */
  heloName?: string;
}

export interface EmailMessage {
  to: string | string[];
  subject: string;
  text: string;
  from?: string;
}

export interface EmailSender {
  readonly name: string;
  send(message: EmailMessage): Promise<void>;
}

/** Minimal duplex the SMTP dialogue needs; injectable in tests. */
export interface SmtpConnection {
  write(data: string): void;
  /** Next complete reply: code + full text (multiline joined). */
  readReply(): Promise<{ code: number; text: string }>;
  /** Upgrade the underlying socket to TLS (STARTTLS). */
  upgradeTls(servername: string): Promise<void>;
  close(): void;
}

export type SmtpConnect = (config: SmtpConfig) => Promise<SmtpConnection>;

class SocketConnection implements SmtpConnection {
  private socket: Socket;
  private buffer = "";
  private waiters: Array<{
    resolve: (r: { code: number; text: string }) => void;
    reject: (e: Error) => void;
  }> = [];
  private lines: string[] = [];
  private failure: Error | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
    this.attach(socket);
  }

  private attach(socket: Socket): void {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\r\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, idx));
        this.buffer = this.buffer.slice(idx + 2);
      }
      this.pump();
    });
    socket.on("error", (err) => this.fail(err));
    socket.on("close", () => {
      if (this.waiters.length > 0) {
        this.fail(new Error("SMTP connection closed unexpectedly"));
      }
    });
  }

  private fail(err: Error): void {
    this.failure = err;
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      // A reply ends at a line "NNN " (space); "NNN-" continues.
      const end = this.lines.findIndex((line) => /^\d{3} /.test(line) || /^\d{3}$/.test(line));
      if (end < 0) return;
      const replyLines = this.lines.splice(0, end + 1);
      const waiter = this.waiters.shift()!;
      waiter.resolve({
        code: Number(replyLines[replyLines.length - 1].slice(0, 3)),
        text: replyLines.join("\n"),
      });
    }
  }

  write(data: string): void {
    this.socket.write(data);
  }

  readReply(): Promise<{ code: number; text: string }> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.pump();
    });
  }

  upgradeTls(servername: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const plain = this.socket;
      plain.removeAllListeners("data");
      plain.removeAllListeners("error");
      plain.removeAllListeners("close");
      this.buffer = "";
      this.lines = [];
      const secure = tlsConnect(
        { socket: plain, servername },
        () => resolve(),
      );
      secure.once("error", reject);
      this.socket = secure;
      this.attach(secure);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

export const defaultSmtpConnect: SmtpConnect = (config) =>
  new Promise((resolve, reject) => {
    const timeoutMs = config.timeoutMs ?? 15_000;
    const socket = config.secure
      ? tlsConnect({ host: config.host, port: config.port, servername: config.host })
      : netConnect({ host: config.host, port: config.port });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`SMTP connection timed out after ${timeoutMs}ms`));
    });
    socket.once("error", reject);
    socket.once(config.secure ? "secureConnect" : "connect", () => {
      socket.removeListener("error", reject);
      resolve(new SocketConnection(socket));
    });
  });

function encodeHeader(value: string): string {
  // RFC 2047 encoded-word for non-ASCII (Arabic subjects/names).
  if (/^[\x20-\x7e]*$/.test(value)) return value.replace(/[\r\n]/g, " ");
  return `=?UTF-8?B?${Buffer.from(value.replace(/[\r\n]/g, " "), "utf8").toString("base64")}?=`;
}

function bareAddress(value: string): string {
  const match = value.match(/<([^>]+)>/);
  return (match ? match[1] : value).trim();
}

function assertAddress(value: string, field: string): string {
  const addr = bareAddress(value);
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(addr) || /[\r\n]/.test(value)) {
    throw new Error(`Invalid email address in ${field}`);
  }
  return addr;
}

/** Builds the RFC 5322 message (exported for tests/inspection). */
export function buildEmailMessage(
  message: EmailMessage,
  defaultFrom: string,
  now: Date = new Date(),
): string {
  const from = message.from ?? defaultFrom;
  assertAddress(from, "from");
  const recipients = Array.isArray(message.to) ? message.to : [message.to];
  recipients.forEach((r) => assertAddress(r, "to"));
  const bodyB64 = Buffer.from(message.text, "utf8")
    .toString("base64")
    .replace(/(.{76})/g, "$1\r\n");
  return [
    `From: ${encodeHeader(from)}`,
    `To: ${recipients.map(encodeHeader).join(", ")}`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${now.toUTCString()}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    bodyB64,
  ].join("\r\n");
}

export class SmtpEmailSender implements EmailSender {
  readonly name = "smtp";
  private config: SmtpConfig;
  private connectImpl: SmtpConnect;

  constructor(config: SmtpConfig, connectImpl: SmtpConnect = defaultSmtpConnect) {
    this.config = config;
    this.connectImpl = connectImpl;
  }

  async send(message: EmailMessage): Promise<void> {
    const cfg = this.config;
    const from = message.from ?? cfg.from;
    const envelopeFrom = assertAddress(from, "from");
    const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map(
      (r) => assertAddress(r, "to"),
    );
    if (recipients.length === 0) throw new Error("Email has no recipients");
    const raw = buildEmailMessage(message, cfg.from);

    const conn = await this.connectImpl(cfg);
    const expect = async (codes: number[], step: string) => {
      const reply = await conn.readReply();
      if (!codes.includes(reply.code)) {
        throw new Error(
          `SMTP ${step} failed with code ${reply.code}: ${reply.text.slice(0, 200)}`,
        );
      }
      return reply;
    };
    const command = async (line: string, codes: number[], step: string) => {
      conn.write(line + "\r\n");
      return expect(codes, step);
    };
    try {
      await expect([220], "greeting");
      const helo = cfg.heloName ?? "localhost";
      let ehlo = await command(`EHLO ${helo}`, [250], "EHLO");
      if (!cfg.secure && cfg.starttls) {
        if (!/STARTTLS/i.test(ehlo.text)) {
          throw new Error("SMTP server does not advertise STARTTLS");
        }
        await command("STARTTLS", [220], "STARTTLS");
        await conn.upgradeTls(cfg.host);
        ehlo = await command(`EHLO ${helo}`, [250], "EHLO after STARTTLS");
      }
      if (cfg.user !== null) {
        if (!/AUTH[^\n]*LOGIN/i.test(ehlo.text)) {
          throw new Error("SMTP server does not advertise AUTH LOGIN");
        }
        await command("AUTH LOGIN", [334], "AUTH LOGIN");
        await command(
          Buffer.from(cfg.user, "utf8").toString("base64"),
          [334],
          "AUTH username",
        );
        // Password goes only here, base64 as the protocol requires;
        // it is never logged and errors carry only the server reply.
        await command(
          Buffer.from(cfg.pass ?? "", "utf8").toString("base64"),
          [235],
          "AUTH password",
        );
      }
      await command(`MAIL FROM:<${envelopeFrom}>`, [250], "MAIL FROM");
      for (const rcpt of recipients) {
        await command(`RCPT TO:<${rcpt}>`, [250, 251], "RCPT TO");
      }
      await command("DATA", [354], "DATA");
      // Dot-stuffing: a lone "." line would end DATA early. Body is
      // base64 so this only guards headers, but keep it correct.
      conn.write(raw.replace(/^\./gm, "..") + "\r\n.\r\n");
      await expect([250], "message body");
      conn.write("QUIT\r\n");
      await conn.readReply().catch(() => undefined);
    } finally {
      conn.close();
    }
  }
}

/** Dev sender: logs subject/recipient only — never the body (tokens). */
export class LogEmailSender implements EmailSender {
  readonly name = "log";
  private log: (line: string) => void;
  constructor(log: (line: string) => void = (l) => console.log(l)) {
    this.log = log;
  }
  async send(message: EmailMessage): Promise<void> {
    this.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        kind: "email",
        provider: this.name,
        to: Array.isArray(message.to) ? message.to : [message.to],
        subject: message.subject,
        // Body deliberately omitted: reset/verification mail carries codes.
      }),
    );
  }
}

/**
 * Picks a sender from config: SMTP when configured, log in
 * development/test, null in production without SMTP (caller must
 * keep auth mail queued rather than pretend it was sent).
 */
export function createEmailSender(
  smtp: SmtpConfig | null,
  nodeEnv: string,
  connectImpl?: SmtpConnect,
): EmailSender | null {
  if (smtp) return new SmtpEmailSender(smtp, connectImpl);
  if (nodeEnv === "production") return null;
  return new LogEmailSender();
}
