// ============================================================
// POST /api/v1/messages/record — record a WhatsApp message that was
// already sent outside wacrm (e.g. by an external bot sharing the
// same WhatsApp number), so it shows in the CRM inbox next to the
// customer's messages.
//
// Record-only: this never calls Meta. It resolves-or-creates the
// contact + conversation for the phone (same helper as
// POST /api/v1/messages), inserts the outbound agent message, and
// updates the conversation's last-message fields exactly the way
// the shared send core does after a real send.
//
// Idempotent on `whatsapp_message_id`: if a message with that id
// already exists in this account, the existing row is returned
// (200, `duplicate: true`) and nothing is inserted or updated, so
// a caller retrying a record post is harmless.
//
// Auth: API key with the `messages:send` scope — the same scope as
// POST /api/v1/messages, since recording writes an outbound message
// into the account's inbox.
//
// Body:
//   {
//     "whatsapp_message_id": "wamid.…",  // required, Meta's id
//     "phone": "+14155550123",           // required, E.164 ("to" also accepted)
//     "direction": "outbound",           // optional, must be outbound
//     "type": "text",                    // text|template|interactive|image|video|document|audio
//     "body": "Hello!",                  // text body, or media caption ("text" also accepted)
//     "media_url": "https://…",          // optional, stored as-is
//     "template_name": "order_update",   // optional, for type=template
//     "name": "Jane Doe"                 // optional, names a newly-created contact
//   }
//
// Response: 201 when recorded, 200 when already present:
//   { "data": { "message_id", "whatsapp_message_id",
//               "conversation_id", "contact_id", "contact_created",
//               "recorded", "duplicate" } }
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { isUniqueViolation } from '@/lib/contacts/dedupe';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';

const RECORDABLE_TYPES = [
  'text',
  'template',
  'interactive',
  'image',
  'video',
  'document',
  'audio',
] as const;

interface ExistingMessage {
  id: string;
  conversation_id: string;
  conversations: { account_id: string; contact_id: string } | null;
}

/**
 * The already-recorded message with this WhatsApp id in this
 * account, or null. Account scoping goes through the conversation,
 * the same join the status sync uses — `messages` has no account_id
 * of its own.
 */
async function findRecordedMessage(
  db: Parameters<typeof resolveConversationByPhone>[0],
  accountId: string,
  whatsappMessageId: string,
): Promise<ExistingMessage | null> {
  const { data, error } = await db
    .from('messages')
    .select('id, conversation_id, conversations!inner(account_id, contact_id)')
    .eq('message_id', whatsappMessageId)
    .eq('conversations.account_id', accountId)
    .limit(1);

  if (error) {
    console.error('[messages/record] existing-message lookup failed:', error);
    throw new SendMessageError('db_error', 'Failed to record message', 500);
  }
  const row = (data ?? [])[0];
  if (!row) return null;
  // Without generated DB types, Supabase infers the embedded
  // conversation as an array even though this many-to-one join
  // returns a single object at runtime. Accept either shape.
  const conversation = Array.isArray(row.conversations)
    ? (row.conversations[0] ?? null)
    : row.conversations;
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    conversations: conversation
      ? {
          account_id: conversation.account_id,
          contact_id: conversation.contact_id,
        }
      : null,
  };
}

function duplicateResponse(
  existing: ExistingMessage,
  whatsappMessageId: string,
) {
  return ok(
    {
      message_id: existing.id,
      whatsapp_message_id: whatsappMessageId,
      conversation_id: existing.conversation_id,
      contact_id: existing.conversations?.contact_id ?? null,
      contact_created: false,
      recorded: false,
      duplicate: true,
    },
    200,
  );
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const whatsappMessageId =
      typeof body.whatsapp_message_id === 'string'
        ? body.whatsapp_message_id.trim()
        : '';
    if (!whatsappMessageId) {
      return fail('bad_request', "'whatsapp_message_id' is required", 400);
    }

    const phone =
      typeof body.phone === 'string'
        ? body.phone.trim()
        : typeof body.to === 'string'
          ? body.to.trim()
          : '';
    if (!phone) {
      return fail('bad_request', "'phone' is required", 400);
    }

    if (
      body.direction !== undefined &&
      body.direction !== null &&
      body.direction !== 'outbound'
    ) {
      return fail(
        'bad_request',
        "Only 'outbound' messages can be recorded",
        400,
      );
    }

    const type = typeof body.type === 'string' ? body.type : 'text';
    if (!(RECORDABLE_TYPES as readonly string[]).includes(type)) {
      return fail('bad_request', `Unsupported type "${type}"`, 400);
    }

    const text =
      typeof body.body === 'string'
        ? body.body
        : typeof body.text === 'string'
          ? body.text
          : null;
    if ((type === 'text' || type === 'interactive') && !text) {
      return fail(
        'bad_request',
        `'body' is required for ${type} messages`,
        400,
      );
    }

    // Idempotency first, before resolving/creating anything: a repeat
    // post must not create a contact/conversation or touch the
    // last-message fields again.
    const existing = await findRecordedMessage(
      ctx.supabase,
      ctx.accountId,
      whatsappMessageId,
    );
    if (existing) {
      return duplicateResponse(existing, whatsappMessageId);
    }

    const resolved = await resolveConversationByPhone(
      ctx.supabase,
      ctx.accountId,
      phone,
      typeof body.name === 'string' ? body.name : null,
    );

    if (resolved.conversationCreated) {
      after(() =>
        dispatchWebhookEvent(
          ctx.supabase,
          ctx.accountId,
          'conversation.created',
          {
            conversation_id: resolved.conversationId,
            contact_id: resolved.contactId,
          },
        ),
      );
    }

    // Same row shape the send core persists after a Meta send — the
    // only difference is Meta was called by the external sender, not
    // by us, and `whatsappMessageId` is theirs.
    const { data: messageRecord, error: msgError } = await ctx.supabase
      .from('messages')
      .insert({
        conversation_id: resolved.conversationId,
        sender_type: 'agent',
        sender_id: null,
        content_type: type,
        content_text: text,
        media_url: typeof body.media_url === 'string' ? body.media_url : null,
        template_name:
          typeof body.template_name === 'string' ? body.template_name : null,
        interactive_payload:
          type === 'interactive' &&
          body.interactive_payload &&
          typeof body.interactive_payload === 'object'
            ? body.interactive_payload
            : null,
        message_id: whatsappMessageId,
        status: 'sent',
        reply_to_message_id: null,
      })
      .select()
      .single();

    if (msgError) {
      // Lost a race against a concurrent record of the same send —
      // the unique index rejected the duplicate. Return the winner.
      if (isUniqueViolation(msgError)) {
        const raced = await findRecordedMessage(
          ctx.supabase,
          ctx.accountId,
          whatsappMessageId,
        );
        if (raced) return duplicateResponse(raced, whatsappMessageId);
      }
      console.error('[messages/record] error inserting message:', msgError);
      return fail('db_error', 'Failed to record message', 500);
    }

    // A delivery/read status may have arrived before this record did;
    // apply anything parked for this wamid, as the send core does.
    await applyPendingMessageStatuses(
      supabaseAdmin(),
      ctx.accountId,
      whatsappMessageId,
    );

    // Conversation last-message fields, identical to the send core.
    const now = new Date().toISOString();
    const { error: convError } = await ctx.supabase
      .from('conversations')
      .update({
        last_message_text: text || `[${type}]`,
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', resolved.conversationId);
    if (convError) {
      console.error('[messages/record] conversation update failed:', convError);
    }

    return ok(
      {
        message_id: messageRecord.id,
        whatsapp_message_id: whatsappMessageId,
        conversation_id: resolved.conversationId,
        contact_id: resolved.contactId,
        contact_created: resolved.contactCreated,
        recorded: true,
        duplicate: false,
      },
      201,
    );
  } catch (err) {
    if (err instanceof SendMessageError) {
      return fail(err.code, err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
