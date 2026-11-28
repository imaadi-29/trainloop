// The MCP server: the "menu of buttons" Claude can press.
// Every tool is plain deterministic code — validate, save, read. All reasoning/writing happens in Claude.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as db from './db.js';
import { moduleFields, checkQuestions } from './validation.js';

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: `Error: ${msg}` }], isError: true });

export function buildMcpServer(workspace, baseUrl) {
  const server = new McpServer(
    { name: 'trainloop', version: '1.0.0' },
    {
      instructions:
        `TrainLoop turns a business's procedures (SOPs) into staff training modules with a graded quiz. ` +
        `Workspace: "${workspace.name}". When the user shares an SOP, policy or process, write clear lesson sections ` +
        `and 5-10 multiple-choice questions that test the critical points, then call create_training_module. ` +
        `New modules are drafts: tell the user to review and publish them in TrainLoop, then share the staff link. ` +
        `Use get_training_results to answer questions about who has completed or failed training.`,
    }
  );

  const editorUrl = (id) => `${baseUrl}/app/module.html?id=${id}`;
  const staffUrl = (code) => `${baseUrl}/t/${code}`;

  server.registerTool(
    'create_training_module',
    {
      title: 'Create training module',
      description:
        'Create a new staff training module (lesson sections + multiple-choice quiz) in TrainLoop from an SOP or process the user provided. ' +
        'It is saved as a draft for the manager to review, edit and publish. Returns the editor link.',
      inputSchema: moduleFields,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        checkQuestions(args.questions);
        const m = await db.insertModule(workspace.id, args, 'claude');
        return ok({
          module_id: m.id,
          title: m.title,
          status: m.status,
          sections: m.sections.length,
          questions: m.questions.length,
          pass_mark: m.pass_mark,
          review_and_publish_here: editorUrl(m.id),
          staff_link_after_publishing: staffUrl(m.share_code),
        });
      } catch (e) {
        return fail(e.message);
      }
    }
  );

  server.registerTool(
    'list_training_modules',
    {
      title: 'List training modules',
      description: 'List all training modules in this TrainLoop workspace with status, question count, attempts and passes.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const rows = await db.listModules(workspace.id);
      return ok(rows.map((r) => ({
        module_id: r.id, title: r.title, status: r.status, questions: r.question_count,
        attempts: r.attempts, passes: r.passes, updated_at: r.updated_at, editor: editorUrl(r.id),
        staff_link: r.status === 'published' ? staffUrl(r.share_code) : null,
      })));
    }
  );

  server.registerTool(
    'get_training_module',
    {
      title: 'Get training module',
      description: 'Get the full content (sections and quiz questions with answers) of one training module, including any edits the manager made in the app.',
      inputSchema: { module_id: z.number().int().describe('Module id from list_training_modules') },
      annotations: { readOnlyHint: true },
    },
    async ({ module_id }) => {
      const m = await db.getModule(workspace.id, module_id);
      if (!m) return fail(`No module ${module_id} in this workspace`);
      return ok({ ...m, workspace_id: undefined, editor: editorUrl(m.id), staff_link: staffUrl(m.share_code) });
    }
  );

  server.registerTool(
    'update_training_module',
    {
      title: 'Update training module',
      description:
        'Update an existing module. Only the fields you pass are replaced (sections/questions replace the whole list, so send the full updated list). ' +
        'Call get_training_module first so you build on the latest version, including the manager\'s manual edits.',
      inputSchema: {
        module_id: z.number().int(),
        title: moduleFields.title.optional(),
        summary: moduleFields.summary,
        sections: moduleFields.sections.optional(),
        questions: moduleFields.questions.optional(),
        pass_mark: moduleFields.pass_mark,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ module_id, ...patch }) => {
      try {
        if (patch.questions) checkQuestions(patch.questions);
        const m = await db.updateModule(workspace.id, module_id, patch);
        if (!m) return fail(`No module ${module_id} in this workspace`);
        return ok({ module_id: m.id, title: m.title, status: m.status, questions: m.questions.length, editor: editorUrl(m.id) });
      } catch (e) {
        return fail(e.message);
      }
    }
  );

  server.registerTool(
    'get_training_results',
    {
      title: 'Get training results',
      description:
        'Get staff completion results for a module: who passed, who has not passed yet (latest attempt per person), scores and attempt history. ' +
        'Omit module_id to get a summary across all modules.',
      inputSchema: { module_id: z.number().int().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ module_id }) => {
      if (module_id != null) {
        const r = await db.moduleResults(workspace.id, module_id);
        return r ? ok(r) : fail(`No module ${module_id} in this workspace`);
      }
      const mods = await db.listModules(workspace.id);
      const all = [];
      for (const m of mods) {
        const r = await db.moduleResults(workspace.id, m.id);
        all.push({ module_id: m.id, title: m.title, status: m.status, people: r.people_count,
          passed: r.passed.map((p) => p.name), not_passed: r.not_passed.map((p) => `${p.name} (${p.percent}%)`) });
      }
      return ok(all);
    }
  );

  return server;
}
