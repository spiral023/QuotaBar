export interface UpdateUiState {
  // "manual": newer version found, but this build cannot auto-update
  // (ZIP/Portable). The user must download it from GitHub.
  status: "disabled" | "idle" | "checking" | "available" | "downloading" | "ready" | "manual" | "error";
  currentVersion: string;
  newVersion: string | null;
  downloadPercent: number;
  error: string | null;
  checkedAt?: string;
  releaseNotes?: string;
}

export type UpdateEvent =
  | { type: "checking" }
  | { type: "available"; version: string }
  | { type: "manual-available"; version: string }
  | { type: "not-available" }
  | { type: "progress"; percent: number }
  | { type: "downloaded"; version: string }
  | { type: "error"; message: string };

export function initialUpdateState(currentVersion: string, enabled: boolean): UpdateUiState {
  return {
    status: enabled ? "idle" : "disabled",
    currentVersion,
    newVersion: null,
    downloadPercent: 0,
    error: null,
  };
}

export function reduceUpdateState(state: UpdateUiState, event: UpdateEvent): UpdateUiState {
  // Im Dev-Build (disabled) ignorieren wir alle Events.
  if (state.status === "disabled") return state;

  switch (event.type) {
    case "checking":
      // A background check can fail while the last download is still installable.
      if (state.status === "ready") return { ...state, error: null };
      return { ...state, status: "checking", error: null };
    case "available":
      if (state.status === "ready" && event.version === state.newVersion) return { ...state, error: null };
      return { ...state, status: "available", newVersion: event.version, downloadPercent: 0, error: null };
    case "manual-available":
      return { ...state, status: "manual", newVersion: event.version, error: null };
    case "not-available":
      return { ...state, status: "idle", newVersion: null, downloadPercent: 0, error: null };
    case "progress":
      if (state.status === "ready") return state;
      return { ...state, status: "downloading", downloadPercent: Math.round(event.percent) };
    case "downloaded":
      return { ...state, status: "ready", newVersion: event.version, downloadPercent: 100, error: null };
    case "error":
      if (state.status === "ready") return { ...state, error: event.message };
      return { ...state, status: "error", error: event.message };
    default:
      return state;
  }
}
