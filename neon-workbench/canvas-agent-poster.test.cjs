const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const Module = require("node:module");
const root = path.resolve(__dirname, "..");
const app = path.join(root, "host-sources/app");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, parent, ...rest) {
  if (name === "./canvas-feature-registry.js" && parent?.filename.startsWith(app + path.sep)) {
    return path.join(__dirname, "design-sources/canvas-feature-registry.js");
  }
  return resolve.call(this, name, parent, ...rest);
};
const core = require("../host-sources/app/canvas-agent-core");
const runtime = require("../host-sources/app/canvas-agent-runtime");
Module._resolveFilename = resolve;
const { runInNewContext } = require("node:vm");
const bridge = fs.readFileSync(path.join(__dirname, "design-sources/script-before-save-bridge.js"), "utf8");
const poster = runtime.parseSkillDocument(fs.readFileSync(path.join(app, "skills/poster-design/SKILL.md"), "utf8"));
const ui = fs.readFileSync(path.join(app, "canvas-agent-ui.js"), "utf8");

test("聊天确认保留最新海报方案、显式画幅和交付范围", () => {
  const read = runInNewContext(ui.slice(ui.indexOf("  function readCanvasAgentApprovedPoster("),
    ui.indexOf("  async function executeCanvasAgentApprovedPoster(")) + "\nreadCanvasAgentApprovedPoster",
  { CanvasAgentCore: core });
  const items = [
    { role: "user", text: "我想设计一张产品海报，你有什么创意建议？", attachments: [{ type: "image", nodeId: "cup" }] },
    { role: "assistant", id: "old", text: "初稿为 4:5 海报。" },
    { role: "user", text: "海报为竖版 3：4，暖米白和深棕，咖啡店陈列。" },
    { role: "assistant", id: "proposal", text: "海报方案：自然晨光下的米白保温杯。上部留白，主标题「带一口热」。把排版文案放在独立文字节点并连接图片节点。自动选模。" },
  ];
  const plan = read(items, "就按这个方案开始制作，先创建工作流，不提交生成。");
  assert.equal(plan.workflowId, "poster-proposal");
  assert.equal(plan.size, "3:4");
  assert.equal(plan.copy, true);
  assert.equal(plan.connect, true);
  assert.deepEqual([...plan.sourceNodeIds], ["cup"]);
  assert.match(plan.proposal, /带一口热/);
  assert.match(plan.requirements, /暖米白和深棕/);
  const imageOnly = read(items, "就按这个方案开始制作，只创建图片节点，不提交生成。");
  assert.equal(imageOnly.copy, false);
  assert.equal(imageOnly.connect, false);
  assert.equal(read(items, "就按这个方案开始制作，先创建工作流，不要生成。").size, "3:4");
  const exact = read(items, "就按这个方案开始制作，用纯文字，768×1024，竖版 3:4，不提交生成。");
  assert.equal(exact.size, "768x1024");
  assert.equal(exact.omitSources, true);
  assert.equal(read(items, "确认海报方案，但先不制作"), null);
});

test("海报交付使用同一工作流标识，校验画幅、文案及持久化连线", async () => {
  const nodes = new Map();
  const edges = new Map();
  const accepted = { workflowId: "poster-approved", requirements: "米白，竖版 3:4。",
    proposal: "主标题：带一口热。海报使用柔和晨光。", size: "3:4", resolution: "1", copy: true, connect: true };
  let responseSize = "3:4";
  let saveEdge = false;
  const execute = runInNewContext(ui.slice(ui.indexOf("  async function executeCanvasAgentApprovedPoster("),
    ui.indexOf("  async function executeCanvasAgentRun(")) + "\nexecuteCanvasAgentApprovedPoster", {
    CanvasAgentConversation: require("../host-sources/app/canvas-agent-conversation"),
    resolveCanvasAgentGenerationParameters: async ({ settings }) => ({ ...settings, model: "fixture-model" }),
    readCanvasAgentMaterialSnapshot: async () => ({ materials: [] }),
    CanvasAgentCanvasApi: {
      async createNode(kind, args, context) {
        const id = context.confirmedDesignWorkflow.workflowId;
        nodes.set(id, { id, kind, model: args.model, size: args.size, resolution: args.resolution,
          prompt: args.prompt, text: args.content });
        return { node_id: id, prompt: args.prompt, x: 400, y: 50, persisted: true };
      },
      async connect(args) {
        if (!saveEdge) return { ok: false, persisted: false, error: "保存连线失败" };
        edges.set(args.from_id, { from: args.from_id, to: args.to_id, to_port: args.to_port });
        return { persisted: true };
      },
      async queryPersistedNodes(ids) {
        return { nodes: ids.map(id => {
          const node = nodes.get(id);
          return node.kind === "image" ? { ...node, size: responseSize } : node;
        }), connections: [...edges.values()], missing_node_ids: [], next_connection_offset: null, board_revision: 7 };
      },
    },
  });
  const run = { generationSettings: { type: "image", size: "auto" } };
  const context = { scope: {}, assertActive() {} };
  await assert.rejects(execute(accepted, run, [], context), /保存连线失败/);
  assert.equal(nodes.size, 2);
  saveEdge = true;
  const receipt = await execute(accepted, run, [], context);
  assert.deepEqual([...receipt.ids], ["poster-approved", "poster-approved-brief"]);
  assert.equal(receipt.revision, 7);
  assert.equal(nodes.size, 2);
  assert.equal(edges.size, 1);
  assert.equal(nodes.get("poster-approved").size, "3:4");
  assert.equal(nodes.get("poster-approved-brief").text, accepted.proposal);
  responseSize = "auto";
  await assert.rejects(execute(accepted, run, [], context), /保存回读不一致/);
});

test("a creative poster request is distinct from discussion or prompt editing", () => {
  for (const input of ["以此产品生成一张春节海报。", "用这个产品设计一张春节海报", "帮我设计产品海报", "不要生图，帮我设计一张海报"]) {
    assert.equal(core.isPosterDesignRequest(input), true, input);
  }
  for (const input of ["如何设计一张春节海报？", "先讨论海报设计方案", "帮我优化海报生成提示词", "把这张人像改成海报风格"]) {
    assert.equal(core.isPosterDesignRequest(input), false, input);
  }
});

test("poster Brief accepts only the ordered, verified sources scoped to this run", () => {
  const fn = bridge.slice(bridge.indexOf("function requestAgentDesignBrief("), bridge.indexOf("function getCanvasAgentResolutionNoticeLabel("));
  const context = { scope: { runId: "ours" } };
  let active = { skillId: "poster-design", runId: "ours", sourceNodeIds: ["phone", "style"] };
  let imageAvailable = true;
  const request = runInNewContext(fn + "\nrequestAgentDesignBrief", {
    assertCanvasAgentContext() {},
    findAgentOwnedCanvasNode(id) { return id; },
    window: { CanvasAgentUi: { getSkillWorkflowContext: () => active },
      getCanvasNodeOutput: () => imageAvailable ? { type: "image", url: "/output/a.png" } : null },
  });
  const args = { workflow: "poster", poster_type: "product", source_node_ids: ["phone", "style"],
    image_prompt: "完整海报提示词", questions: [] };
  assert.deepEqual([...request(args, context).source_node_ids], args.source_node_ids);
  assert.equal(request(args, context).image_prompt, args.image_prompt);
  assert.throws(() => request({ ...args, source_node_ids: ["other"] }, context), /素材/);
  assert.throws(() => request({ ...args, source_node_ids: ["style", "phone"] }, context), /素材/);
  imageAvailable = false;
  assert.throws(() => request(args, context), /真实图片/);
  imageAvailable = true;
  active = { ...active, runId: "elsewhere" };
  assert.throws(() => request(args, context), /海报/);
});

test("bundled poster is versioned, uses existing node capabilities, and references real documentation", () => {
  assert.equal(poster.id, "poster-design");
  assert.equal(poster.metadata.version, "1.1.0");
  assert.ok(poster.canvas.capabilities.includes("node.image.create"));
  assert.ok(!poster.instructions.includes("图集"));
  for (const name of ["creative-brief", "poster-playbook", "festival-poster"]) {
    const filename = `references/${name}.md`;
    assert.ok(poster.instructions.includes(filename));
    assert.ok(fs.statSync(path.join(app, "skills/poster-design", filename)).size > 1000);
  }
});

test("a poster planning action with visual material exposes only planning tools to the provider", () => {
  const prompt = "用这个图片设计一张春节海报。";
  const built = runtime.buildProviderTurnRequest({
    prompt, skill_mode: "manual", skill_id: poster.id, skill_workflow: true,
    vision_images: ["data:image/jpeg;base64,/9j/AAAA"],
  }, { skills: [poster] });
  assert.deepEqual(built.tools.map(tool => tool.function.name).sort(), ["read_skill_reference", "request_design_brief"]);
  assert.ok(built.messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === "image_url")));
});
