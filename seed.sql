-- Example seed memories for local development and onboarding.
-- Replace with your own editorial voice and content strategy after cloning.

INSERT INTO memories (key, title, content_md, tags, version, updated_by, updated_at)
VALUES (
  'writing_style',
  'Example Editorial Writing Style Guide',
  '## Voice & Perspective
- Write in a clear, direct first-person voice aimed at fellow engineers.
- Keep explanations grounded, practical, and free of hype.

## Anti-AI-Slop Checklist
- Open with the concrete problem or observation in the first two lines.
- Include at least one verifiable artifact: a code snippet, benchmark, trade-off, or before/after comparison.
- Vary sentence length and prefer plain language over filler transitions.

## Structure & Closing
- Use descriptive headings rather than generic labels like "Conclusion".
- End with a concise takeaway or an open engineering question for readers.',
  '["style","writing","example"]',
  1,
  'manual',
  '2026-01-01T00:00:00.000Z'
)
ON CONFLICT(key) DO NOTHING;

INSERT INTO memories (key, title, content_md, tags, version, updated_by, updated_at)
VALUES (
  'content_strategy',
  'Example Technical Blog Content Strategy',
  '## Publishing Workflow
- Source of truth: Markdown/MDX drafts stored in a Git repository.
- Review and publish manually through your personal CMS before going live.

## Core Topics
1. Web architecture and performance engineering
2. UI engineering, accessibility, and interaction craft
3. Practical developer workflows and tooling

## Cadence
- Publish deep-dive technical notes regularly rather than chasing daily volume.
- Distill each long-form article into short, standalone takeaways for social channels.',
  '["strategy","content","example"]',
  1,
  'manual',
  '2026-01-01T00:00:00.000Z'
)
ON CONFLICT(key) DO NOTHING;
