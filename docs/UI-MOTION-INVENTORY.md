# 画匣 · 可动元素清单（M0.6）

> 由 `node scripts/motion-inventory.mjs` 从 `src/**/*.css` 扫描生成。
> 用途：新增动画前先在这里找归属；找不到就**新增一行**，不要随手写。
> 硬纪律：只动 transform / opacity / filter；每条都必须有 reduced-motion 或 data-motion 降级。

| 文件 | 选择器 | 允许的属性 / 关键帧 | 时长 | 降级 |
|---|---|---|---|---|
| `src\App.css` | `.spinner` | keyframes:spin | 0.8s | ✅ |
| `src\App.css` | `.btn` | background, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.icon-button` | background, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.brand-switch` | box-shadow, ease | 0.18s | ✅ |
| `src\App.css` | `.brand-switch.is-flipping` | keyframes:hx-brand-flip | 0.62s | ✅ |
| `src\App.css` | `.brand-switch.is-flipping` | keyframes:none | — | ✅ |
| `src\App.css` | `.splitter-v::after` | background, ease | 0.15s 0.15s | ✅ |
| `src\App.css` | `.sidebar-collapse` | color, ease | 0.15s 0.15s | ✅ |
| `src\App.css` | `.nav-item` | background, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.nav-caret` | transform, ease | 0.15s | ✅ |
| `src\App.css` | `.main-panel.is-mode-switching` | keyframes:hx-mode-in | 0.3s | ✅ |
| `src\App.css` | `.main-panel.is-mode-switching` | keyframes:none | — | ✅ |
| `src\App.css` | `.segmented button` | background, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.page-rail` | opacity, ease | 0.18s 0.18s | ✅ |
| `src\App.css` | `.archive-card` | transform, ease | 0.18s 0.18s | ✅ |
| `src\App.css` | `.archive-cover img` | transform, ease | 0.4s | ✅ |
| `src\App.css` | `.cover-progress-track > span` | width, ease | 0.3s | ✅ |
| `src\App.css` | `.archive-hover-hint` | opacity, ease | 0.18s 0.18s | ✅ |
| `src\App.css` | `.skeleton-cover` | keyframes:shimmer | 1.4s | ✅ |
| `src\App.css` | `.skeleton-line` | keyframes:shimmer | 1.4s | ✅ |
| `src\App.css` | `.drawer-backdrop` | keyframes:fade-in | 0.18s | ✅ |
| `src\App.css` | `.detail-drawer` | keyframes:slide-in | 0.24s | ✅ |
| `src\App.css` | `.rating-status` | color, ease | 0.2s | ✅ |
| `src\App.css` | `.rating-preset` | border-color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.collection-toggle` | border-color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.modal-backdrop` | keyframes:fade-in | 0.18s | ✅ |
| `src\App.css` | `.modal` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.progress-fill` | width, ease | 0.25s | ✅ |
| `src\App.css` | `.progress-track.is-indeterminate .progress-fill` | keyframes:indeterminate | 1.3s | ✅ |
| `src\App.css` | `.import-dialog` | border-color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.import-dropzone` | border-color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.toast` | keyframes:toast-in | 0.22s | ✅ |
| `src\App.css` | `.tag-filter-popover` | keyframes:pop-in | 0.16s | ✅ |
| `src\App.css` | `.tag-center` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.tag-row-count` | background, ease | 0.15s 0.15s | ✅ |
| `src\App.css` | `.tag-category-head svg:first-child` | transform, ease | 0.15s | ✅ |
| `src\App.css` | `.tag-graph-modal` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.tag-graph-edges line` | opacity, ease | 0.15s | ✅ |
| `src\App.css` | `.tag-graph-node` | opacity, ease | 0.15s | ✅ |
| `src\App.css` | `.tag-graph-node circle` | fill-opacity, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.archive-quick` | opacity, ease | 0.18s 0.18s | ✅ |
| `src\App.css` | `.archive-queue-controls` | opacity, ease | 0.16s | ✅ |
| `src\App.css` | `.reader` | keyframes:fade-in | 0.15s | ✅ |
| `src\App.css` | `.archive-card.is-drag-origin` | keyframes:hx-dash-flow | 1.2s | ✅ |
| `src\App.css` | `.archive-card.is-drag-origin` | keyframes:none | — | ✅ |
| `src\App.css` | `.holo-layer` | opacity, ease | 0.18s | ✅ |
| `src\App.css` | `.reader-wheel-hint-dot` | top | 0.06s | ✅ |
| `src\App.css` | `.reader-progress span` | width, ease | 0.18s | ✅ |
| `src\App.css` | `.reader.is-immersive .reader-head, .reader.is-immersive .reader-bar` | opacity, ease | 0.22s 0.22s | ✅ |
| `src\App.css` | `.reader-immersive-page` | opacity, ease | 0.2s | ✅ |
| `src\App.css` | `.reader-immersive-bar span` | width, ease | 0.18s | ✅ |
| `src\App.css` | `.reader-corner-toggle` | opacity, ease | 0.2s | ✅ |
| `src\App.css` | `.collection-editor` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.name-dialog` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.trash-tab` | background, ease | 0.15s 0.15s | ✅ |
| `src\App.css` | `.drop-overlay` | keyframes:fade-in | 0.15s | ✅ |
| `src\App.css` | `.queue-panel` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.release-panel` | keyframes:pop-in | 0.2s | ✅ |
| `src\App.css` | `.drawer-backdrop.is-docked` | keyframes:none | — | ✅ |
| `src\App.css` | `.drawer-backdrop.is-docked .detail-drawer` | keyframes:none | — | ✅ |
| `src\App.css` | `.series-strip-head.is-toggle` | color, ease | 0.18s | ✅ |
| `src\App.css` | `.series-strip-caret` | transform | 0.24s | ✅ |
| `src\App.css` | `.series-strip-body` | grid-template-rows | 0.32s 0.24s | ✅ |
| `src\App.css` | `.series-cover img` | opacity, ease | 0.55s | ✅ |
| `src\App.css` | `.series-dots i` | background, ease | 0.2s 0.2s | ✅ |
| `src\App.css` | `.reader-stage.is-actual img` | width, ease-out | 0.15s 0.15s | ✅ |
| `src\App.css` | `.keys-binding.is-recording` | keyframes:keys-recording | 1s | ✅ |
| `src\App.css` | `.copy-title` | opacity, ease | 0.15s | ✅ |
| `src\App.css` | `.reader-zone-handle::after` | background, ease | 0.15s | ✅ |
| `src\App.css` | `.panel-embedded > *` | keyframes:none | — | ✅ |
| `src\App.css` | `.wallpaper-lock-body` | keyframes:lock-in | 0.28s | ✅ |
| `src\App.css` | `.wallpaper-lock-body.is-error` | keyframes:lock-shake | 0.38s | ✅ |
| `src\App.css` | `.new-tab-grid button` | border-color | 0.15s 0.15s | ✅ |
| `src\App.css` | `.net-dl-pulse` | keyframes:net-dl-pulse | 1.5s | ✅ |
| `src\App.css` | `.net-dl-input` | border-color, ease | 2s 2s | ✅ |
| `src\App.css` | `.net-dl-item` | border-color, ease | 2s 2s | ✅ |
| `src\App.css` | `.source-link` | border-color, ease | 2s 2s | ✅ |
| `src\App.css` | `.reader-stage.page-anim img` | keyframes:huaxia-page-in | 0.18s | ✅ |
| `src\App.css` | `.archive-grid > .archive-card, .series-grid > .series-grid-card, .series-strip-grid > .series-grid-card` | keyframes:hx-rise-in | 0.38s | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(1), .series-grid > .series-grid-card:nth-child(1)` | keyframes:0ms | 0ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(2), .series-grid > .series-grid-card:nth-child(2)` | keyframes:28ms | 28ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(3), .series-grid > .series-grid-card:nth-child(3)` | keyframes:56ms | 56ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(4), .series-grid > .series-grid-card:nth-child(4)` | keyframes:84ms | 84ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(5), .series-grid > .series-grid-card:nth-child(5)` | keyframes:112ms | 112ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(6), .series-grid > .series-grid-card:nth-child(6)` | keyframes:140ms | 140ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(7), .series-grid > .series-grid-card:nth-child(7)` | keyframes:168ms | 168ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(8), .series-grid > .series-grid-card:nth-child(8)` | keyframes:196ms | 196ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(9), .series-grid > .series-grid-card:nth-child(9)` | keyframes:224ms | 224ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(10), .series-grid > .series-grid-card:nth-child(10)` | keyframes:252ms | 252ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(11), .series-grid > .series-grid-card:nth-child(11)` | keyframes:280ms | 280ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(12), .series-grid > .series-grid-card:nth-child(12)` | keyframes:308ms | 308ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(13), .series-grid > .series-grid-card:nth-child(13)` | keyframes:336ms | 336ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(14), .series-grid > .series-grid-card:nth-child(14)` | keyframes:364ms | 364ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(15), .series-grid > .series-grid-card:nth-child(15)` | keyframes:392ms | 392ms | ✅ |
| `src\App.css` | `.archive-grid > .archive-card:nth-child(16), .series-grid > .series-grid-card:nth-child(16)` | keyframes:420ms | 420ms | ✅ |
| `src\App.css` | `.panel-tab-slot:not([hidden])` | keyframes:hx-panel-in | 0.28s | ✅ |
| `src\App.css` | `.modal-backdrop .queue-panel, .modal-backdrop .loose-panel, .modal-backdrop .tag-center, .modal-backdrop .settings-dialog` | keyframes:hx-panel-in | 0.3s | ✅ |
| `src\App.css` | `.detail-drawer:not(.is-docked), .series-drawer` | keyframes:hx-drawer-in | 0.34s | ✅ |
| `src\App.css` | `.drawer-backdrop:not(.is-docked), .series-drawer-backdrop` | keyframes:fade-in | 0.22s | ✅ |
| `src\App.css` | `.progress-fill::after` | keyframes:hx-sweep | 1.5s | ✅ |
| `src\App.css` | `.progress-fill.is-paused::after, .progress-track.is-indeterminate .progress-fill::after` | keyframes:none | — | ✅ |
| `src\App.css` | `.btn:active:not(:disabled), .icon-button:active:not(:disabled), .nav-item:active, .ctx-menu button:active` | keyframes:hx-btn-pop | 0.36s | ✅ |
| `src\App.css` | `.toast` | keyframes:hx-toast-in | 0.4s | ✅ |
| `src\App.css` | `.toast-icon` | keyframes:hx-btn-pop | 0.42s 0.06s | ✅ |
| `src\App.css` | `.nav-active-indicator` | top | 0.32s 0.32s | ✅ |
| `src\App.css` | `.search-field, .tag-filter-search, .series-name-input, .series-note-input, .series-label-input` | border-color, ease | 0.2s 0.2s | ✅ |
| `src\App.css` | `.nav-row.is-removing` | keyframes:hx-collapse-out | 0.28s | ✅ |
| `src\App.css` | `.count-roll` | keyframes:hx-count-roll | 0.32s | ✅ |
| `src\App.css` | `.ctx-menu, .reader-menu` | keyframes:hx-menu-in | 0.18s | ✅ |
| `src\App.css` | `.nav-collection-list` | opacity, ease | 0.24s | ✅ |
| `src\App.css` | `.nav-collection-list.is-collapsed` | max-height | 0.32s 0.24s | ✅ |
| `src\App.css` | `.wallpaper-lock-img.is-entering` | keyframes:hx-wall-fade | 1.1s | ✅ |
| `src\App.css` | `.archive-grid > .archive-card, .series-grid > .series-grid-card, .series-strip-grid > .series-grid-card, .panel-tab-slot:not([hidden]), .modal-backdrop .queue-panel, .modal-backdrop .loose-panel, .modal-backdrop .tag-center, .modal-backdrop .settings-dialog, .detail-drawer:not(.is-docked), .series-drawer, .drawer-backdrop:not(.is-docked), .series-drawer-backdrop, .toast, .toast-icon, .ctx-menu, .reader-menu, .count-roll, .wallpaper-lock-img.is-entering, .btn:active:not(:disabled), .icon-button:active:not(:disabled), .nav-item:active, .ctx-menu button:active` | keyframes:none | — | ✅ |
| `src\App.css` | `.progress-fill::after` | keyframes:none | — | ✅ |
| `src\App.css` | `.nav-collection-list, .nav-active-indicator` | none | — | ✅ |
| `src\App.css` | `.tag-row.is-sortable` | transform | 0.2s 0.2s | ✅ |
| `src\App.css` | `.tag-drag-handle` | color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.tag-row.is-sortable, .tag-drag-handle` | none | — | ✅ |
| `src\App.css` | `.tag-row.is-dragging, .tag-row.is-drag-over` | keyframes:none | — | ✅ |
| `src\App.css` | `.progress-track.is-parsing .progress-fill` | none, keyframes:hx-reverse-load | 1.2s | ✅ |
| `src\App.css` | `.fw-burst` | keyframes:fw-burst | 1.25s | ✅ |
| `src\App.css` | `.fw-burst::before` | keyframes:fw-flash | 45s | ✅ |
| `src\App.css` | `.fw-spark` | keyframes:fw-spark | 1s | ✅ |
| `src\App.css` | `.fw-confetti` | keyframes:fw-confetti-fall | 1.4s | ✅ |
| `src\App.css` | `.progress-track.is-parsing .progress-fill` | keyframes:none | — | ✅ |
| `src\App.css` | `.reader-prefs` | keyframes:prefs-in | 0.16s | ✅ |
| `src\App.css` | `.boot-wall` | keyframes:boot-wall-in | 1.1s | ✅ |
| `src\App.css` | `.boot-wall.is-under` | keyframes:boot-wall-out | 1.1s | ✅ |
| `src\App.css` | `.boot-wall img` | keyframes:boot-kenburns | 16s | ✅ |
| `src\App.css` | `.boot-core` | keyframes:boot-core-in | 0.7s | ✅ |
| `src\App.css` | `.boot-mark` | keyframes:boot-mark-float | 3.2s | ✅ |
| `src\App.css` | `.boot-bar-breath` | keyframes:boot-breath | 2.6s | ✅ |
| `src\App.css` | `.boot-bar-sweep` | keyframes:boot-sweep | 1.6s | ✅ |
| `src\App.css` | `.boot-stage` | keyframes:boot-stage-in | 0.35s | ✅ |
| `src\App.css` | `.boot-wall, .boot-wall img, .boot-core, .boot-stage, .boot-bar-breath, .boot-bar-sweep, .boot-mark, .boot-mark-float` | keyframes:none | — | ✅ |
| `src\App.css` | `.tab-group-chip` | width, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.workspace-tab.is-drag-over` | keyframes:tab-drop-pulse | 1s | ✅ |
| `src\App.css` | `.window-control` | background, ease | 0.13s 0.13s | ✅ |
| `src\App.css` | `.tab-drag-ghost` | keyframes:tab-ghost-in | 0.12s | ✅ |
| `src\App.css` | `.merge-hint-bar` | opacity, ease | 0.16s | ✅ |
| `src\App.css` | `.group-color-dot` | transform, ease | 0.12s | ✅ |
| `src\App.css` | `.settings-nav-item` | background, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.settings-nav-item::before` | height, ease | 0.18s | ✅ |
| `src\App.css` | `.vl-card` | border-color, ease | 15s 15s | ✅ |
| `src\App.css` | `.vl-wait-ring` | keyframes:vl-spin | 0.9s | ✅ |
| `src\App.css` | `.vl-dot` | keyframes:vl-pulse | 1s | ✅ |
| `src\App.css` | `.nav-flyout` | keyframes:hx-flyout-in | 0.14s | ✅ |
| `src\App.css` | `.video-detail-play` | transform, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.nav-flyout` | keyframes:none | — | ✅ |
| `src\App.css` | `.video-detail.is-immersive .video-detail-head` | opacity, ease | 0.22s 0.22s | ✅ |
| `src\App.css` | `.ctx-star` | color, ease | 0.12s 0.12s | ✅ |
| `src\App.css` | `.window-controls-passthrough` | opacity, ease | 0.18s | ✅ |
| `src\App.css` | `.window-control-passthrough` | background, ease | 0.14s 0.14s | ✅ |
| `src\App.css` | `.series-tab-card` | border-color, ease | 0.16s 0.16s | ✅ |
| `src\App.css` | `.vp-bar` | opacity, ease | 0.2s 0.2s | ✅ |
| `src\App.css` | `.vp-btn` | background, ease | 0.14s 0.14s | ✅ |
| `src\App.css` | `.vl-drop-chip` | border-color, ease | 12s 12s | ✅ |
| `src\design\cards.css` | `.archive-card` | transform | --dur-base --dur-base | ✅ |
| `src\design\cards.css` | `.archive-card.is-pressing, .archive-card:active:not(:has(button:active))` | — | --dur-instant | ✅ |
| `src\design\cards.css` | `.archive-card.is-spotlight-resetting` | --mx | --dur-slower --dur-slower | ✅ |
| `src\design\cards.css` | `.archive-cover img` | filter, calc(min(var(--i | 200ms 200ms | ✅ |
| `src\design\cards.css` | `.archive-cover img.is-settled` | transform | --dur-slow 0s | ✅ |
| `src\design\cards.css` | `.archive-cover > .archive-spotlight` | opacity | --dur-fast | ✅ |
| `src\design\cards.css` | `.archive-cover::after` | opacity | --dur-base | ✅ |
| `src\design\cards.css` | `.archive-hover-hint` | opacity | --dur-base --dur-base | ✅ |
| `src\design\cards.css` | `.archive-quick:not(.is-queue)` | opacity, calc(var(--i | --dur-quick --dur-base | ✅ |
| `src\design\cards.css` | `.archive-quick:not(.is-queue):active` | — | --dur-instant 0s | ✅ |
| `src\design\cards.css` | `.archive-quick.is-receipting > svg, .rating-badge.is-receipting > svg` | keyframes:hx-heartbeat | 300ms | ✅ |
| `src\design\cards.css` | `.archive-receipt-particle` | keyframes:hx-spark | 420ms | ✅ |
| `src\design\cards.css` | `.archive-receipt-flash` | keyframes:hx-receipt-flash | 420ms | ✅ |
| `src\design\cards.css` | `.archive-card:hover .archive-body h3` | color | --dur-fast | ✅ |
| `src\design\cards.css` | `.archive-grid > .archive-card, .series-grid > .series-grid-card` | keyframes:var(--dur-slow), keyframes:var(--ease-out) | --dur-slow | ✅ |
| `src\design\cards.css` | `.archive-card.is-spotlight-resetting` | none | — | ✅ |
| `src\design\cards.css` | `.archive-cover > .archive-spotlight` | none | — | ✅ |
| `src\design\cards.css` | `.archive-cover img` | opacity | 1ms 0s | ✅ |
| `src\design\cards.css` | `.archive-quick:not(.is-queue), .archive-card:hover .archive-quick:not(.is-queue), .archive-card:focus-within .archive-quick:not(.is-queue), .archive-quick:not(.is-queue):focus-visible` | opacity | 1ms 0s | ✅ |
| `src\design\cards.css` | `.archive-quick.is-receipting > svg, .rating-badge.is-receipting > svg, .archive-receipt-particle, .archive-receipt-flash` | keyframes:none | — | ✅ |
| `src\design\drawer.css` | `.detail-drawer` | keyframes:slide-in | --dur-slow | ✅ |
| `src\design\empty.css` | `.empty-icon` | keyframes:empty-breathe | 4s | ✅ |
| `src\design\empty.css` | `.empty-icon` | keyframes:none | — | ✅ |
| `src\design\motion.css` | `.nav-row.is-removing` | keyframes:hx-collapse-out | --dur-base | ✅ |
| `src\design\motion.css` | `.nav-row.is-entering, .collection-item.is-entering, .tag-item.is-entering` | keyframes:hx-item-in | --dur-base | ✅ |
| `src\design\motion.css` | `.btn:active, .icon-button:active` | keyframes:hx-btn-pop | 240ms | ✅ |
| `src\design\motion.css` | `.skeleton-cover, .skeleton-line` | keyframes:shimmer | 1.6s | ✅ |
| `src\design\motion.css` | `.stagger > *, .stagger-tight > *, .stagger-slow > *` | keyframes:hx-rise-in | --dur-quick | ✅ |
| `src\design\motion.css` | `.stagger > *` | keyframes:calc(var(--i, | 32ms | ✅ |
| `src\design\motion.css` | `.stagger > *:nth-child(n + 9)` | keyframes:220ms | 220ms | ✅ |
| `src\design\motion.css` | `.stagger-tight > *` | keyframes:calc(var(--i, | 16ms | ✅ |
| `src\design\motion.css` | `.stagger-tight > *:nth-child(n + 9)` | keyframes:112ms | 112ms | ✅ |
| `src\design\motion.css` | `.stagger-slow > *` | keyframes:calc(var(--i, | 48ms | ✅ |
| `src\design\motion.css` | `.stagger-slow > *:nth-child(n + 9)` | keyframes:336ms | 336ms | ✅ |
| `src\design\motion.css` | `*, *::before, *::after` | keyframes:1ms, keyframes:1, !important | 1ms 1ms | ✅ |
| `src\design\motion.css` | `.stagger > *, .stagger-tight > *, .stagger-slow > *, .nav-row.is-removing, .nav-row.is-entering, .collection-item.is-entering, .tag-item.is-entering` | keyframes:none | — | ✅ |
| `src\design\motion.css` | `.btn:active, .icon-button:active` | keyframes:none | — | ✅ |
| `src\design\motion.css` | `::view-transition-old(hx-cover)` | keyframes:hx-fade-out | 120ms | ✅ |
| `src\design\motion.css` | `::view-transition-new(hx-cover)` | keyframes:hx-rise-in | 320ms | ✅ |
| `src\design\motion.css` | `::view-transition-old(hx-title), ::view-transition-new(hx-title)` | keyframes:160ms | 160ms | ✅ |
| `src\design\motion.css` | `html[data-motion="reduced"] .stagger > *, html[data-motion="reduced"] .stagger-tight > *, html[data-motion="reduced"] .stagger-slow > *, html[data-motion="reduced"] .nav-row.is-removing, html[data-motion="reduced"] .nav-row.is-entering, html[data-motion="reduced"] .collection-item.is-entering, html[data-motion="reduced"] .tag-item.is-entering, html[data-motion="reduced"] .btn:active, html[data-motion="reduced"] .icon-button:active` | keyframes:none | — | ✅ |
| `src\design\motion.css` | `html[data-motion="reduced"] *` | keyframes:linear | — | ✅ |
| `src\design\motion.css` | `html[data-motion="reduced"] .hx-motion-fade-only` | keyframes:hx-fade-in | — | ✅ |
| `src\design\motion.css` | `html[data-motion="off"] *, html[data-motion="off"] *::before, html[data-motion="off"] *::after` | keyframes:none, none, !important | — | ✅ |
| `src\design\overlay.css` | `.modal-backdrop, .drawer-backdrop` | keyframes:fade-in | --dur-base | ✅ |
| `src\design\overlay.css` | `.modal` | keyframes:pop-in | --dur-base | ✅ |
| `src\design\overlay.css` | `.modal-backdrop .queue-panel, .modal-backdrop .loose-panel, .modal-backdrop .tag-center, .modal-backdrop .settings-dialog` | keyframes:hx-panel-in | --dur-slow | ✅ |
| `src\design\overlay.css` | `.toast` | keyframes:toast-in | --dur-base | ✅ |
| `src\design\overlay.css` | `.toast-close` | color | --dur-fast --dur-fast | ✅ |
| `src\design\overlay.css` | `.modal, .toast, .modal-backdrop, .drawer-backdrop` | keyframes:none | — | ✅ |
| `src\design\polish.css` | `.cover-placeholder::after` | keyframes:cover-placeholder-sweep | 2.4s | ✅ |
| `src\design\polish.css` | `.archive-grid > .archive-card:nth-child(3n + 2) .cover-placeholder::after` | keyframes:-0.8s | 0.8s | ✅ |
| `src\design\polish.css` | `.archive-grid > .archive-card:nth-child(3n + 3) .cover-placeholder::after` | keyframes:-1.6s | 1.6s | ✅ |
| `src\design\polish.css` | `.holo-layer` | opacity, keyframes:holo-drift, keyframes:paused | --dur-base 6s | ✅ |
| `src\design\polish.css` | `.holo-host:hover .holo-layer` | keyframes:running | — | ✅ |
| `src\design\polish.css` | `.detail-cover` | box-shadow | --dur-slow --dur-base | ✅ |
| `src\design\polish.css` | `.cover-placeholder::after, .holo-layer` | keyframes:none | — | ✅ |
| `src\design\reader.css` | `.reader` | keyframes:fade-in | --dur-base | ✅ |
| `src\design\reader.css` | `.reader-page-jump input` | border-color | --dur-fast --dur-fast | ✅ |
| `src\design\reader.css` | `.reader-zoom-step` | color | --dur-fast --dur-fast | ✅ |
| `src\design\reader.css` | `.reader-progress span` | width | --dur-base | ✅ |
| `src\design\reader.css` | `.reader-wheel-hint-dot` | top | 60ms | ✅ |
| `src\design\reader.css` | `.reader.is-immersive .reader-head, .reader.is-immersive .reader-bar` | opacity | --dur-base --dur-base | ✅ |
| `src\design\sidebar.css` | `.nav-item` | background | --dur-fast --dur-fast | ✅ |
| `src\design\sidebar.css` | `.nav-item > svg` | color | --dur-fast --dur-base | ✅ |
| `src\design\sidebar.css` | `.nav-caret` | transform | --dur-base | ✅ |
| `src\dev\lab.css` | `.tok-row.is-run .tok-dot` | keyframes:lab-slide | 640ms | ✅ |
| `src\dev\lab.css` | `.stagger.is-run > *` | keyframes:lab-rise | --dur-quick | ✅ |
| `src\dev\lab.css` | `.stagger.is-run > *` | keyframes:calc(var(--i, | 32ms | ✅ |
| `src\dev\lab.css` | `.stagger.is-run > *:nth-child(n + 9)` | keyframes:220ms | 220ms | ✅ |
| `src\dev\lab.css` | `::view-transition-old(lab-cover)` | keyframes:lab-fade-out | 120ms | ✅ |
| `src\dev\lab.css` | `::view-transition-new(lab-cover)` | keyframes:lab-rise | --dur-slower | ✅ |
| `src\dev\lab.css` | `.drawer.is-run` | keyframes:lab-drawer | --dur-slow | ✅ |
| `src\dev\lab.css` | `.scrim.is-run` | keyframes:lab-fade-in | --dur-slow | ✅ |
| `src\dev\lab.css` | `.dlg.is-run` | keyframes:lab-grow | --dur-slower | ✅ |
| `src\dev\lab.css` | `.toast.is-run` | keyframes:lab-toast | --dur-slow | ✅ |
| `src\dev\lab.css` | `.tab.is-new` | keyframes:lab-tab-grow | --dur-quick | ✅ |
| `src\dev\lab.css` | `.tab.is-closing` | keyframes:lab-tab-collapse | --dur-quick | ✅ |
| `src\dev\lab.css` | `.sk` | keyframes:lab-shimmer | 1.6s | ✅ |
| `src\dev\lab.css` | `.sk.is-done` | keyframes:lab-fade-in | --dur-base | ✅ |
| `src\dev\lab.css` | `.press.is-run` | keyframes:lab-press | --dur-instant | ✅ |
| `src\dev\lab.css` | `[data-motion="reduced"] *, [data-motion="reduced"] *::before, [data-motion="reduced"] *::after` | keyframes:lab-fade-in | — | ✅ |
| `src\dev\lab.css` | `[data-motion="off"] *, [data-motion="off"] *::before, [data-motion="off"] *::after` | keyframes:none, none, !important | — | ✅ |

合计 240 条规则。
