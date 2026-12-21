import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  applyHostFonts,
  McpUiOpenLinkResultSchema as ToggleAuxPaneResultSchema,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

/**
 * Safely extract structured JSON payload from an MCP CallToolResult or notification params.
 */
export function parseToolPayload(res) {
  if (!res) return { ok: false, error: "Empty tool response" };
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent;
  }
  const firstText = Array.isArray(res.content)
    ? res.content.find((c) => c && c.type === "text" && typeof c.text === "string")?.text
    : undefined;

  if (firstText) {
    try {
      const parsed = JSON.parse(firstText);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      if (res.isError) {
        return { ok: false, error: firstText };
      }
      return { ok: true, message: firstText };
    }
  }

  if (res.isError) {
    return { ok: false, error: "Tool execution returned an error." };
  }
  return {};
}

/**
 * Apply Antigravity / MCP host theme, CSS variables, and host fonts to document.
 */
export function syncHostAppearance(ctx) {
  if (!ctx) return;
  if (ctx.theme === "dark" || ctx.theme === "light") {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables && typeof ctx.styles.variables === "object") {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (typeof ctx.styles?.css?.fonts === "string" && ctx.styles.css.fonts.trim()) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

/**
 * Create and initialize the SEP-1865 MCP App bridge.
 * Registers ALL notification/lifecycle handlers BEFORE calling app.connect().
 */
export function createSwarmBridge({
  onInitialToolInput,
  onInitialToolResult,
  onToolCancelled,
  onHostContextChanged,
  onTeardown,
}) {
  const app = new App(
    {
      name: "GeminiSwarmPanel",
      version: "1.0.0",
    },
    {},
    {
      autoResize: true,
    }
  );

  let connected = false;

  // MUST register ALL handlers BEFORE calling await app.connect()!
  app.ontoolinput = (params) => {
    onInitialToolInput?.(params?.arguments || {});
  };

  app.ontoolresult = (params) => {
    const payload = parseToolPayload(params);
    onInitialToolResult?.(payload, Boolean(params?.isError));
  };

  app.ontoolcancelled = (params) => {
    onToolCancelled?.(params?.reason || "Tool call cancelled");
  };

  app.onhostcontextchanged = (ctx) => {
    syncHostAppearance(ctx);
    onHostContextChanged?.(app.getHostContext() || ctx);
  };

  app.onteardown = async () => {
    onTeardown?.();
    return {};
  };

  async function connect() {
    await app.connect();
    connected = true;
    const ctx = app.getHostContext();
    syncHostAppearance(ctx);
    return {
      hostContext: ctx,
      hostCapabilities: app.getHostCapabilities(),
      hostVersion: app.getHostVersion(),
    };
  }

  function isConnected() {
    return connected;
  }

  function getHostCapabilities() {
    return connected ? app.getHostCapabilities() : undefined;
  }

  function getHostContext() {
    return connected ? app.getHostContext() : undefined;
  }

  function canSendMessage() {
    return Boolean(getHostCapabilities()?.message);
  }

  async function callTool(name, args = {}) {
    if (!connected) {
      throw new Error("MCP App is not connected to host yet.");
    }
    const res = await app.callServerTool({
      name,
      arguments: args,
    });
    const data = parseToolPayload(res);
    return {
      raw: res,
      isError: Boolean(res?.isError) || data?.ok === false,
      data,
    };
  }

  async function openFileInAuxPane(absPath) {
    if (!connected) {
      return { ok: false, unsupported: true, error: "Not connected to MCP host" };
    }
    try {
      const result = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: {
            tabType: "fileView",
            uri: "file://" + encodeURI(absPath),
          },
        },
        ToggleAuxPaneResultSchema
      );
      if (result?.isError) {
        return {
          ok: false,
          unsupported: false,
          error: "Host could not open file preview in side pane.",
        };
      }
      return { ok: true };
    } catch (err) {
      const code = err?.code;
      const msg = err instanceof Error ? err.message : String(err);
      const unsupported = code === -32601 || /method not found|not supported|unknown method/i.test(msg);
      return {
        ok: false,
        unsupported,
        error: msg,
      };
    }
  }

  async function sendCoordinatorMessage(text) {
    if (!canSendMessage()) {
      throw new Error("Coordinator chat messaging is unavailable in this view.");
    }
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      throw new Error("Host declined to send message to conversation.");
    }
    return res;
  }

  async function saveViewStateSafe(viewState) {
    try {
      const cap = getHostCapabilities()?.viewState;
      if (connected && cap && !cap.readOnly) {
        await app.setViewState(viewState);
      }
    } catch {
      // Optional capability; ignore cleanly
    }
  }

  return {
    app,
    connect,
    isConnected,
    getHostCapabilities,
    getHostContext,
    canSendMessage,
    callTool,
    openFileInAuxPane,
    sendCoordinatorMessage,
    saveViewStateSafe,
  };
}
