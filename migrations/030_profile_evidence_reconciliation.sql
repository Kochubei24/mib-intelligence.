-- Record profile changes caused by editing or removing source messages.
ALTER TABLE participant_profile_revisions
  DROP CONSTRAINT IF EXISTS participant_profile_revisions_change_source_check;

ALTER TABLE participant_profile_revisions
  ADD CONSTRAINT participant_profile_revisions_change_source_check
  CHECK (change_source IN (
    'baseline',
    'memory_analysis',
    'creator_edit',
    'blocked_cleanup',
    'source_message_edited',
    'source_message_removed'
  ));
