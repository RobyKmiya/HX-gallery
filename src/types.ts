export interface LibraryState {
  libraryPath: string | null;
  libraryName: string | null;
  archiveCount: number;
  missingCount: number;
  totalSize: number;
  lastLibraryPath: string | null;
  error: string | null;
  /** 库正在后台打开（外接硬盘唤醒中）：停在加载屏轮询。 */
  loading?: boolean;
}

export interface ArchiveCardData {
  id: number;
  title: string;
  fileName: string;
  ext: string;
  fileSize: number;
  rating: number;
  /** 心仪：独立于评分的个性化开关，只有它为真才启用卡面特效。 */
  favorite: boolean;
  pageCount: number;
  addedAt: number;
  fileMtime: number;
  coverPath: string | null;
  filePath: string;
  note: string | null;
  missing: boolean;
  error: string | null;
  lastReadAt: number | null;
  lastPage: number;
  /** 打开过多少次；待看目录的加权挑选按它降权。 */
  readCount: number;
  groupBucket?: number;
  groupLabel?: string;
  groupCategory?: string;
}

export interface ArchiveGroupData {
  bucket: number;
  count: number;
  label?: string;
  category?: string;
}

export interface TrashedArchive {
  id: number;
  title: string;
  fileName: string;
  ext: string;
  fileSize: number;
  pageCount: number;
  lastReadAt: number | null;
  lastPage: number;
  missing: boolean;
  coverPath: string | null;
  deletedAt: number;
}

export interface ReaderInfo {
  pageCount: number;
  lastPage: number;
  bookmarks: ReaderBookmark[];
}

export interface ReaderBookmark {
  id: number;
  archiveId: number;
  page: number;
  createdAt: number;
}

/**
 * 单页元信息。图片本身由 `gallery://` 协议提供（见 api.readerPageUrl），
 * 不再随 IPC 传输 base64。
 */
export interface ReaderPage {
  index: number;
  name: string;
  /** 压缩包版本号（修改时间-大小），拼进取图 URL 做缓存键。 */
  version: string;
  /** 这一页的字节数，用来决定要不要预取。 */
  bytes: number;
}

/** 动图页（gif / 动画 webp）的帧元数据；静态页 animated=false。 */
export interface AnimMeta {
  animated: boolean;
  frames: number;
  /** 播一遍的总时长（毫秒），播放模式据此决定「播完翻页」的时刻。 */
  totalDurationMs: number;
  width: number;
  height: number;
}

/** 缩略图体积小，继续内联成 data URL，省一次协议往返。 */
export interface ReaderThumb {
  index: number;
  name: string;
  dataUrl: string;
}

export interface ArchivePage {
  items: ArchiveCardData[];
  total: number;
  page: number;
  pageSize: number;
  groups?: ArchiveGroupData[];
  /** 合集卡：只在「纯浏览」的第 1 页返回。 */
  series?: SeriesSummary[];
}

/** 合集里的一本。 */
export interface SeriesItem {
  archiveId: number;
  position: number;
  label: string | null;
  title: string;
  coverPath: string | null;
  pageCount: number;
  missing: boolean;
  /** 1.4.16：逐话详情展示的详细信息。 */
  rating: number;
  fileSize: number;
  addedAt: number;
  lastReadAt: number | null;
  lastPage: number;
  ext: string;
}

/** 合集（连载盒子）：只记关系，不复制文件。 */
export interface SeriesSummary {
  id: number;
  name: string;
  note: string | null;
  coverArchiveId: number | null;
  itemCount: number;
  items: SeriesItem[];
}

export interface Tag {
  id: number;
  number: number;
  name: string;
  originalName: string;
  translatedName: string | null;
  translationSource: string | null;
  translatedAt: number | null;
  category: string | null;
  mergedInto: number | null;
  deletedAt: number | null;
  count: number;
  /** 待看目录挑选权重。默认 100；0 表示不想看到带此标签的画集。 */
  weight: number;
  /** 别名（v14）：合并进来的近义词、手工登记的写法；能搜到但不显示在卡片上。 */
  aliases: string[];
}

export interface TagEdge {
  source: number;
  target: number;
  weight: number;
}

/** 批量导入时送往后端的一条标签。category 是已映射好的大类路径。 */
export interface TagDraft {
  name: string;
  category: string | null;
}

export interface BulkTagFailure {
  name: string;
  reason: string;
}

export interface BulkTagReport {
  added: number;
  linked: number;
  existing: number;
  categorized: number;
  failed: BulkTagFailure[];
}

export interface TagGraph {
  nodes: Tag[];
  edges: TagEdge[];
}

/**
 * 收藏夹图标形状。
 * 1.4.3：新增 folder / image 两种——散图收藏夹用 image，普通收藏夹用 heart，
 * 两者不再撞脸（管理员点名「散图收藏夹和默认收藏夹图标冲突」）。
 */
export type CollectionIcon =
  | "star"
  | "heart"
  | "bookmark"
  | "tag"
  | "folder"
  | "image"
  | "book"
  | "film"
  | "music"
  | "crown"
  | "gem"
  | "flame"
  | "cloud"
  | "moon"
  | "pin"
  | "sparkle"
  | "circle"
  | "square";

export interface Collection {
  id: number;
  name: string;
  isDefault: boolean;
  count: number;
  sortOrder: number;
  coverArchiveId: number | null;
  coverPath: string | null;
  deletedAt: number | null;
  /** 侧栏图标形状（纯填充色块）。 */
  icon: CollectionIcon;
  /** 图标填充色 #rrggbb。 */
  color: string;
}

export type SortKey =
  | "added_at"
  | "file_mtime"
  | "rating"
  | "file_size"
  | "title"
  | "page_count"
  | "last_read_at"
  /** 1.4.22：进度排序——看得越少越靠前，读完的沉底。 */
  | "progress";

/** 待看目录。以日期命名，最多同时存在 3 个。 */
export interface Queue {
  id: number;
  name: string;
  createdAt: number;
  /** 目录里的画集总数。 */
  count: number;
  /** 其中已读完的本数。 */
  finished: number;
}

/** 生成待看目录的选项。 */
/** 散图收藏夹 · 区（一个真实文件夹 + 一组单图记录）。 */
export interface LooseImageCollection {
  id: number;
  name: string;
  folder: string;
  count: number;
  favorites: number;
}

/** 散图收藏夹 · 单图记录（kind=file 磁盘引用 / archive_page 画廊源页引用）。 */
export interface LooseImage {
  id: number;
  collectionId: number;
  kind: "file" | "archive_page";
  path: string | null;
  archiveId: number | null;
  pageIndex: number | null;
  archiveTitle: string | null;
  rating: number;
  favorite: boolean;
  fileSize: number | null;
  missing: boolean;
  addedAt: number;
}

/** 匣浏览器 · 油猴脚本元数据（==UserScript== 头解析结果）。 */
export interface GmScriptMeta {
  id: string;
  name: string;
  version: string;
  description: string;
  matches: string[];
  includes: string[];
  excludes: string[];
  runAt: string;
  enabled: boolean;
}

export interface QueueFillOptions {
  /** 每个目录放几本，默认 10。 */
  size?: number;
  /** 只在这批标签里挑（并集）；为空表示全库。 */
  tagIds?: number[];
  /** 是否允许挑已经看过的本，默认 false。 */
  includeRead?: boolean;
}

export interface QueueFillReport {
  queue: Queue;
  added: number;
  /** 候选池里被 0 权重标签排除掉的本数。 */
  excludedByWeight: number;
  candidates: number;
  titles: string[];
}

/** 「退出后自动发布」的状态。 */
export interface ReleaseStatus {
  /** 已经排好一次发布，等应用退出。 */
  pending: boolean;
  /** success / failed / running / none */
  lastResult: string;
  lastAt: number;
  lastMessage: string;
  scriptPath: string;
  logPath: string;
}

export interface ReleaseState {
  /** 画匣源码目录（含 scripts/release.mjs）。 */
  sourceDir: string | null;
  autoOnExit: boolean;
  relaunchAfter: boolean;
  status: ReleaseStatus;
  /** 下次关窗是否会真的发布（有实质更新才发） */
  readiness?: {
    hasBaseline: boolean;
    lastVersion: string;
    lastHead: string;
    currentHead: string;
    dirty: boolean;
    hasChanges: boolean;
    reason: string;
  };
}

export type SortDirection = "asc" | "desc";

export type ViewMode = "scroll" | "pages";

export type TagFilterMode = "and" | "or" | "exclude";

export type ReadStatus = "unread" | "reading" | "finished";

export type GroupMode = "none" | "rating" | "tag" | "collection";

export interface TagCategory {
  id: number;
  name: string;
  parentId: number | null;
  path: string;
  depth: number;
}

/**
 * 新页 → 主界面 的导航意图。
 *
 * 新页（NewTab）挂在 WorkspaceTabs 里，真正的主界面筛选状态在 LibraryView 里，
 * 所以新页只发意图，LibraryView 收到后自己切筛选。
 */
export type NavIntent =
  | { kind: "home" }
  | { kind: "collection"; id: number }
  | { kind: "loose" }
  | { kind: "recent" }
  /** M6②：引擎右键「在画匣搜索标签」——把选中文本落进主页搜索框。 */
  | { kind: "search"; text: string };

/** 浏览历史一条。 */
export interface HistoryEntry {
  id: number;
  url: string;
  title: string;
  visitedAt: number;
}

/** 账号簿一条（密码不随列表下发，点「显示」才单独解密取）。 */
export interface CredentialEntry {
  id: number;
  site: string;
  username: string;
  note: string;
  updatedAt: number;
}

/** 网络画集下载任务状态（多任务管理器：每项一份）。 */
export interface NetDlStatus {
  running: boolean;
  finished: boolean;
  error: string;
  stage: string;
  done: number;
  total: number;
  /** A6 打包阶段进度：打包中的张数 / 总张数（下载阶段为 0）。 */
  pack_done: number;
  pack_total: number;
  title: string;
  tags: [string, string][];
  path: string;
  /** 1.3.0：第一张缩略图（作品卡片预览，可关）。 */
  cover: string;
  /** 1.3.2 M7-A：归一化站点（exhentai/nhentai/18comic/wnacg）。 */
  site: string;
}

/** 1.3.5 M7-A2：下载前确认层里追加的一个标签。 */
export interface DownloadIntentTag {
  name: string;
  /** 中文分类（作者 / 作品 / 角色 / 语言 / 其他 / tag），空串表示不指定。 */
  category: string;
}

/** 1.3.5 M7-A2：下载意图——入库时追加标签 + 直接进收藏夹。 */
export interface DownloadIntent {
  tags: DownloadIntentTag[];
  collectionId: number | null;
  /**
   * 1.4.10：影/画分类决策。
   * auto = 按站点与类型自动判断；gallery = 全部当画集；video = 全部当视频。
   */
  kind?: "auto" | "gallery" | "video";
}

/** 站点登录态快照一条（Cookie 密文不下发，只显示站点与保存时间）。 */
export interface SiteLoginEntry {
  id: number;
  host: string;
  note: string;
  updatedAt: number;
}

/** 网页元素屏蔽一条（元素选择器选的）。 */
export interface BlockedEntry {
  host: string;
  selector: string;
  count: number;
}

/** 壁纸来源（壁纸锁 / 新页背景共用）。 */
export interface WallpaperSource {
  kind: "loose" | "archive" | "file";
  /** loose: 图片 id；archive: "archiveId:pageIndex"；file: 绝对路径。 */
  reference: string;
  /**
   * 显示区域（object-position 百分比，0-100，缺省 50/50 居中）。
   * 锁屏壁纸不支持拖动平移；显示区域在设置 → 壁纸锁 里拖这张图来定。
   */
  crop?: { x: number; y: number } | null;
}

export interface WallpaperLockConfig {
  enabled: boolean;
  walls: WallpaperSource[];
  /** 轮换间隔秒；0 或只有一张不轮换。 */
  intervalSecs: number;
  /** 是否已设密码（哈希不下发，前端只用来切「直接进入」界面）。 */
  hasPassword?: boolean;
}

export interface ArchiveQuery {
  page?: number;
  pageSize?: number;
  sort?: SortKey;
  direction?: SortDirection;
  collectionId?: number;
  /** 只看某个待看目录里的画集。 */
  queueId?: number;
  tagIds?: number[];
  tagMode?: TagFilterMode;
  ratingBuckets?: number[];
  readStatuses?: ReadStatus[];
  missingOnly?: boolean;
  search?: string;
  group?: GroupMode;
  /** 只取这几本（合集详情里按 id 取单本用）。 */
  archiveIds?: number[];
}

export interface TagTranslationInput {
  id: number;
  translatedName: string | null;
  source?: string;
}

export interface ImportOptions {
  addToCollection?: number;
  preserveStructure?: boolean;
  /** 导入成功后挂到每一本新画集上的标签。 */
  tags?: TagDraft[];
  /** 按文件单独指定的标签：命中的文件用自己这份，否则回落到 `tags`。 */
  pathTags?: { path: string; tags: TagDraft[] }[];
  /** 加密压缩包密码：一行一个；单行 = 所有加密包共用。 */
  passwords?: string[];
}

/** 导入面板里的一行：拖进来之后、点确认之前的状态。 */
export interface StageItem {
  /** 源文件绝对路径，导入时原样回传。 */
  path: string;
  fileName: string;
  /** 去掉扩展名，作为标题初值展示。 */
  stem: string;
  extension: string;
  sizeBytes: number;
  /** 压缩包里的图片张数；批量较大时后端不数，为 null。 */
  pageCount: number | null;
  /**
   * 1.4.8：包内视频条目数（杂包分流用）。
   * 0 = 纯图片包；>0 且 pageCount > videoCount = 杂包，前端给用户选怎么导。
   */
  videoCount?: number;
  /** 库里已有同名同大小的记录，导入时会被跳过。 */
  duplicate: boolean;
  /** 文件本身就在库目录内，导入只建索引、不复制。 */
  inLibrary: boolean;
  /** 无法导入的原因。 */
  issue: string | null;
}

export interface StageReport {
  items: StageItem[];
  errors: ImportErrorItem[];
  totalBytes: number;
}

export interface ImportProgress {
  current: number;
  total: number;
  fileName: string;
  imported: number;
  skipped: number;
  failed: number;
  phase: string;
}

export interface ImportErrorItem {
  file: string;
  message: string;
}

export interface ImportReport {
  imported: number;
  skipped: number;
  failed: number;
  errors: ImportErrorItem[];
  message: string;
  /** 本次真正入库的画集 id（按导入顺序），供「导入后合成合集」用。 */
  archiveIds?: number[];
}

/** D2 M1：一次受控 WebView 抓取并入库的结果。 */
export interface D2FetchReport {
  title: string;
  sourceUrl: string;
  pageUrl: string;
  imageUrl: string;
  cbzPath: string;
  /** 成功下载并写入 CBZ 的张数。 */
  pages: number;
  /** 失败（跳过）的张数。 */
  failed: number;
  importReport: ImportReport;
}

/** D2：`d2://done` 事件负载。 */
export interface D2Done {
  ok: boolean;
  stage: string;
  report: D2FetchReport | null;
  error: string | null;
}

export interface ScanReport {
  found: number;
  added: number;
  updated: number;
  missing: number;
  errors: string[];
  elapsedMs: number;
  message: string;
}
