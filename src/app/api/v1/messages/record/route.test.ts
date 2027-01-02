import { beforeEach, describe, expect, it, vi } from 'vitest';

// Minimal chainable Supabase stand-in: records inserts/updates and
// resolves each query from the per-test state.
const state = vi.hoisted(() => ({
  existing: [] as unknown[],
  inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  updates: [] as Array<{ table: string; patch: Record<string, unknown> }>,
}));

function makeDb() {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = chain;
      builder.eq = chain;
      builder.limit = () =>
        Promise.resolve({ data: state.existing, error: null });
      builder.insert = (row: Record<string, unknown>) => {
        state.inserts.push({ table, row });
        return builder;
      };
      builder.update = (patch: Record<string, unknown>) => {
        state.updates.push({ table, patch });
        return builder;
      };
      builder.single = () =>
        Promise.resolve({ data: { id: 'm-new' }, error: null });
      // Awaiting the builder (the conversations update) resolves clean.
      builder.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: null });
      return builder;
    },
  };
}

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  requireApiKey: vi.fn(),
  resolveConversationByPhone: vi.fn(),
  applyPendingMessageStatuses: vi.fn(async () => []),
  dispatchWebhookEvent: vi.fn(),
  db: null as unknown,
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (callback: () => unknown) => {
    mocks.afterCallbacks.push(callback);
  },
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: mocks.requireApiKey,
}));

vi.mock('@/lib/whatsapp/resolve-conversation', () => ({
  resolveConversationByPhone: mocks.resolveConversationByPhone,
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: mocks.applyPendingMessageStatuses,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => mocks.db,
}));

vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: mocks.dispatchWebhookEvent,
}));

import { POST } from './route';

function recordRequest(body: Record<string, unknown>) {
  return new Request('https://x.test/api/v1/messages/record', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const validBody = {
  whatsapp_message_id: 'wamid.123',
  phone: '+919876543210',
  direction: 'outbound',
  type: 'text',
  body: 'Payment karo aur screenshot bhejo.',
};

beforeEach(() => {
  state.existing = [];
  state.inserts = [];
  state.updates = [];
  mocks.afterCallbacks = [];
  mocks.db = makeDb();
  mocks.requireApiKey.mockReset();
  mocks.requireApiKey.mockResolvedValue({
    supabase: mocks.db,
    accountId: 'account-1',
  });
  mocks.resolveConversationByPhone.mockReset();
  mocks.resolveConversationByPhone.mockResolvedValue({
    conversationId: 'cv1',
    contactId: 'c1',
    contactCreated: false,
    conversationCreated: false,
  });
  mocks.applyPendingMessageStatuses.mockClear();
  mocks.dispatchWebhookEvent.mockClear();
});

describe('POST /api/v1/messages/record', () => {
  it('records an outbound agent message and updates the conversation, without sending', async () => {
    const res = await POST(recordRequest(validBody));
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data).toMatchObject({
      message_id: 'm-new',
      whatsapp_message_id: 'wamid.123',
      conversation_id: 'cv1',
      contact_id: 'c1',
      recorded: true,
      duplicate: false,
    });

    // Same auth + scope as POST /api/v1/messages.
    expect(mocks.requireApiKey).toHaveBeenCalledWith(
      expect.anything(),
      'messages:send',
    );
    expect(mocks.resolveConversationByPhone).toHaveBeenCalledWith(
      mocks.db,
      'account-1',
      '+919876543210',
      null,
    );

    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0].table).toBe('messages');
    expect(state.inserts[0].row).toMatchObject({
      conversation_id: 'cv1',
      sender_type: 'agent',
      sender_id: null,
      content_type: 'text',
      content_text: 'Payment karo aur screenshot bhejo.',
      message_id: 'wamid.123',
      status: 'sent',
    });

    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].table).toBe('conversations');
    expect(state.updates[0].patch.last_message_text).toBe(
      'Payment karo aur screenshot bhejo.',
    );
    expect(state.updates[0].patch.last_message_at).toBeTruthy();
    expect(state.updates[0].patch.updated_at).toBe(
      state.updates[0].patch.last_message_at,
    );
  });

  it('is idempotent on whatsapp_message_id: a repeat post inserts nothing', async () => {
    state.existing = [
      {
        id: 'm-old',
        conversation_id: 'cv1',
        conversations: { account_id: 'account-1', contact_id: 'c1' },
      },
    ];

    const res = await POST(recordRequest(validBody));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({
      message_id: 'm-old',
      recorded: false,
      duplicate: true,
    });
    expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('rejects a missing whatsapp_message_id', async () => {
    const res = await POST(
      recordRequest({ phone: '+919876543210', type: 'text', body: 'Hi' }),
    );
    expect(res.status).toBe(400);
    expect(state.inserts).toHaveLength(0);
  });

  it('rejects recording an inbound message', async () => {
    const res = await POST(
      recordRequest({ ...validBody, direction: 'inbound' }),
    );
    expect(res.status).toBe(400);
    expect(state.inserts).toHaveLength(0);
  });

  it('records a media message with an empty caption', async () => {
    const res = await POST(
      recordRequest({ ...validBody, type: 'image', body: '' }),
    );
    expect(res.status).toBe(201);
    expect(state.inserts[0].row).toMatchObject({
      content_type: 'image',
      content_text: '',
    });
    expect(state.updates[0].patch.last_message_text).toBe('[image]');
  });
});
