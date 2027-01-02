// ============================================================
// DELETE /api/v1/tags/{name} — remove a tag from every contact
//
// Scope: contacts:write.
//
// The slot bot labels a contact with the price they paid (POST
// /api/v1/contacts with `tags`) and clears those labels when the day's
// lobby ends. Without this route the only public way to remove a tag is
// PATCH /api/v1/contacts/{id}, which replaces one contact's whole tag
// set: one call per contact, plus a race with anything tagging in
// between.
//
// Name matching is case-insensitive, the same rule the tag writer uses
// (resolveImportTagIds). A name that matches no tag returns 200 with
// removed: 0, so clearing the same label twice is safe.
//
// Removal dispatches no automation events, matching the dashboard's own
// removeContactTag — only tag_added dispatches.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { findTagIdsByName } from '@/lib/contacts/resolve-import-tags';

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ name: string }> }
) {
  try {
    const ctx = await requireApiKey(_request, 'contacts:write');
    const { name } = await params;

    let tagName = '';
    try {
      tagName = decodeURIComponent(name ?? '').trim();
    } catch {
      return fail('bad_request', 'Tag name is not valid URL encoding', 400);
    }
    if (!tagName) return fail('bad_request', 'Tag name is required', 400);

    const tagIdByKey = await findTagIdsByName(ctx.supabase, ctx.accountId, [
      tagName,
    ]);
    const tagId = tagIdByKey.get(tagName.toLowerCase()) ?? null;
    if (!tagId) return ok({ name: tagName, tag_id: null, removed: 0 });

    // The tag belongs to this account, so every join row for it does too.
    const { data: removed, error } = await ctx.supabase
      .from('contact_tags')
      .delete()
      .eq('tag_id', tagId)
      .select('contact_id');

    if (error) {
      console.error('[api/v1/tags] clear error:', error);
      return fail('internal', 'Failed to clear tag', 500);
    }

    return ok({
      name: tagName,
      tag_id: tagId,
      removed: (removed ?? []).length,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
