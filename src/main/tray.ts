import { Tray } from "electron";
import { isDeepStrictEqual } from "node:util";
import type { TrayAccount } from "./liveAccounts";
import { renderTrayIcon } from "../icon/renderTrayIcon";
import { buildIconState } from "../icon/iconState";
import { normalizeProviderOrder, sortByProviderOrder } from "../providers/providerOrder";
import { UsageProvider, UsageSnapshot } from "../providers/types";
import { RefreshLoop } from "../usage/refreshLoop";
import { buildTrayMenu, nativeTrayMenu, type TrayMenuModel } from "./menu";
import { TrayMenuWindow } from "./trayMenuWindow";
import type { DetailsWindowController } from "./detailsWindow";
import { quitAndInstall } from "./updater";
import type { UpdateUiState } from "./updateState";
import { buildTooltip } from "./trayPresentation";

const STALE_RESUME_THRESHOLD_S = 300; // 5 Minuten Sleep → Stale-Indikator

export class TrayController {
  private tray: Tray;
  private snapshots: UsageSnapshot[] = [];
  private detailsWindow: DetailsWindowController | null = null;
  private isStaleAfterResume = false;
  private updateState: UpdateUiState | null = null;
  private providerOrder: string[];
  private menu: TrayMenuModel | null = null;
  private menuRevision = 0;
  private pin: TrayAccount | null = null;
  private readonly popup = new TrayMenuWindow(() => this.showNativeMenu());

  constructor(
    private readonly providers: UsageProvider[],
    private readonly refreshLoop: RefreshLoop,
    private readonly onRescanUsageData: () => Promise<void>,
    providerOrder?: unknown,
  ) {
    this.providerOrder = normalizeProviderOrder(providerOrder);
    this.tray = new Tray(renderTrayIcon({ bars: [], hasError: false }));
    this.tray.setToolTip("QuotaBar");
    this.tray.on("double-click", () => void this.showMenu());
    this.tray.on("click", () => void this.showMenu());
    this.tray.on("right-click", () => void this.showMenu());
    this.refreshLoop.onRefresh((snapshots) => {
      this.snapshots = snapshots;
      void this.update();
    });
  }

  getTray(): Tray {
    return this.tray;
  }

  setSnapshots(snapshots: UsageSnapshot[]): void {
    this.snapshots = snapshots;
    this.tray.setImage(renderTrayIcon(buildIconState(this.snapshots, this.providerOrder)));
    this.tray.setToolTip(buildTooltip(this.snapshots, this.providerOrder, this.pin));
  }

  setPinnedAccount(pin: TrayAccount | null) {
    if (isDeepStrictEqual(this.pin, pin) || this.tray.isDestroyed()) return;
    this.pin = pin;
    this.tray.setToolTip(buildTooltip(this.snapshots, this.providerOrder, pin));
    void this.rebuildMenu({ readAuthHints: false });
  }

  setProviderOrder(order: unknown): void {
    this.providerOrder = normalizeProviderOrder(order);
    void this.update();
  }

  setDetailsWindow(dw: DetailsWindowController): void {
    this.detailsWindow = dw;
  }

  setUpdateState(state: UpdateUiState): void {
    this.updateState = state;
    void this.rebuildMenu();
  }

  /** Shows "Refreshing…" in the tooltip after a long sleep; cleared automatically by the next refresh. */
  notifyStaleAfterResume(sleepSeconds: number): void {
    if (sleepSeconds >= STALE_RESUME_THRESHOLD_S) {
      this.isStaleAfterResume = true;
      this.tray.setToolTip("QuotaBar – Refreshing…");
    }
  }

  async update(): Promise<void> {
    this.isStaleAfterResume = false;
    this.tray.setImage(renderTrayIcon(buildIconState(this.snapshots, this.providerOrder)));
    this.tray.setToolTip(buildTooltip(this.snapshots, this.providerOrder, this.pin));
    await this.rebuildMenu();
  }

  async rebuildMenu(options?: { readAuthHints: boolean }): Promise<void> {
    const orderedProviders = sortByProviderOrder(this.providers, this.providerOrder, (provider) => provider.id);
    const revision = ++this.menuRevision;
    const menu = await buildTrayMenu(this.snapshots, orderedProviders, {
      refreshNow: async () => {
        // The refresh listener owns tray updates, including manual requests.
        await this.refreshLoop.refreshNow("manual");
      },
      rebuildMenu: () => void this.rebuildMenu(),
      openDashboard: () => {
        this.detailsWindow?.open(
          () => void this.refreshLoop.refreshNow("dashboard"),
          () => void this.refreshLoop.recomputeCost(),
        );
      },
      rescanUsageData: this.onRescanUsageData,
      updateReady: this.updateState?.status === "ready",
      updateVersion: this.updateState?.newVersion ?? null,
      installUpdate: () => quitAndInstall(),
    }, { ...options, pin: this.pin });
    if (revision !== this.menuRevision) return;
    const first = !this.menu;
    this.menu = menu;
    this.popup.update(menu);
    if (first) void this.popup.prepare(menu).catch(() => { /* Retry on the first click. */ });
  }

  private showNativeMenu(): void {
    if (this.menu && !this.tray.isDestroyed()) this.tray.popUpContextMenu(nativeTrayMenu(this.menu));
  }

  isMenuVisible(): boolean { return this.popup.isVisible(); }

  async showMenu(): Promise<void> {
    this.refreshLoop.catchUpAfterIdle();
    try {
      if (!this.menu) await this.rebuildMenu({ readAuthHints: false });
      if (!this.menu || this.tray.isDestroyed()) return;
      await this.popup.show(this.menu, this.tray.getBounds());
      // Refresh countdowns and login hints without making a click wait for credential files.
      void this.rebuildMenu().catch(() => { /* Keep the last usable menu. */ });
    } catch { this.showNativeMenu(); }
  }
}
