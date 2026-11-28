// Shared input rules. Used by both the MCP tools (Claude's input) and the web editor (human input),
// so data is always the same shape no matter who created it.
import { z } from 'zod';

export const sectionSchema = z.object({
  heading: z.string().min(1).max(200).describe('Short section heading, e.g. "Before opening"'),
  body: z.string().min(1).max(5000).describe('Plain-text lesson content for this section. Use short lines; "- " for bullet points.'),
});

export const questionSchema = z.object({
  question: z.string().min(1).max(500).describe('The quiz question'),
  options: z.array(z.string().min(1).max(300)).min(2).max(6).describe('2-6 answer options'),
  correct_index: z.number().int().min(0).describe('0-based index of the correct option in `options`'),
  explanation: z.string().max(1000).optional().describe('Why the correct answer is right (shown to staff after submitting)'),
});

export const moduleFields = {
  title: z.string().min(1).max(200).describe('Training module title, e.g. "Food Safety: Opening Checklist"'),
  summary: z.string().max(1000).optional().describe('One or two sentences on what staff will learn'),
  sections: z.array(sectionSchema).min(1).max(20).describe('The lesson content, split into short sections'),
  questions: z.array(questionSchema).min(1).max(30).describe('Multiple-choice quiz checking the key points'),
  pass_mark: z.number().int().min(1).max(100).optional().describe('Percent required to pass (default 80)'),
};

// Cross-field check zod can't express per-field: correct_index must point at a real option.
export function checkQuestions(questions = []) {
  questions.forEach((q, i) => {
    if (q.correct_index >= q.options.length) {
      throw new Error(`Question ${i + 1}: correct_index ${q.correct_index} is out of range for ${q.options.length} options`);
    }
  });
}

export const moduleBody = z.object(moduleFields);
export const modulePatch = z.object({
  title: moduleFields.title.optional(),
  summary: moduleFields.summary,
  sections: moduleFields.sections.optional(),
  questions: moduleFields.questions.optional(),
  pass_mark: moduleFields.pass_mark,
  status: z.enum(['draft', 'published']).optional(),
});
