export type ConsoleMode = "integrated" | "managed" | "demo";

declare const __CONSOLE_MODE__: ConsoleMode | undefined;

const selectedMode = typeof __CONSOLE_MODE__ === "string" ? __CONSOLE_MODE__ : "integrated";

export const consoleMode: ConsoleMode =
  selectedMode === "managed" || selectedMode === "demo" ? selectedMode : "integrated";

// Keep the fixture chunk out of both real deployment builds.
export const loadDemo = () =>
  typeof __CONSOLE_MODE__ === "string" && __CONSOLE_MODE__ === "demo"
    ? import("@app/demo/backend")
    : Promise.reject(new Error("The demo backend is not available in this build."));
