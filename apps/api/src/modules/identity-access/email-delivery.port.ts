export interface OutboundEmailMessage {
  to: string;
  template: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET' | 'WORKSPACE_INVITATION';
  token: string;
  expiresAt: Date;
  metadata?: {
    workspaceName?: string;
    role?: string;
  };
}

export interface EmailDeliveryPort {
  send(message: OutboundEmailMessage): Promise<void>;
}

/**
 * Default non-production sink that records deliveries in memory for local/test
 * inspection without ever printing raw tokens to stdout/logs or HTTP responses.
 */
export class InMemoryEmailDeliveryAdapter implements EmailDeliveryPort {
  public readonly sent: OutboundEmailMessage[] = [];

  async send(message: OutboundEmailMessage): Promise<void> {
    this.sent.push(message);
  }

  clear(): void {
    this.sent.length = 0;
  }
}
