//! 1.3.5 M7-A2：下载意图（下载前确认的分类 / 追加标签 / 目标收藏夹）。
//!
//! 为什么单独一个模块：`netdl` 负责下载、`d2` 负责入库，两者已经互相独立，
//! 意图要跨这条边界传递，又不能把 `netdl` 拉进 `d2`（会成环）。
//! 做法和 `netdl::CURRENT_TASK` 一致：启动任务时按 task_id 登记意图，
//! 下载线程启动后认领到线程本地，入库时由 `d2` 取走并落库，用完即清。

use std::cell::RefCell;
use std::sync::Mutex;

/// 确认层里用户加的一个标签。
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
pub struct IntentTag {
    pub name: String,
    /// 中文分类（作者 / 作品 / 角色 / 语言 / 其他 / tag…），空串表示不指定。
    #[serde(default)]
    pub category: String,
}

/// 一次下载的用户意图。
#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DownloadIntent {
    /// 追加标签（作品页解析出来的标签仍会照常入库，这里是「再补几条」）。
    pub tags: Vec<IntentTag>,
    /// 入库后直接放进这个收藏夹。
    pub collection_id: Option<i64>,
    /// 1.4.10：影/画分类决策。
    /// `auto` = 按站点与类型自动判断；`gallery` = 全部当画集；`video` = 全部当视频。
    /// 空串等同 auto（兼容旧前端不传）。
    pub kind: String,
}

impl DownloadIntent {
    /// 1.4.10：分类决策归一化。未知值一律按 auto 处理，不报错。
    pub fn kind_mode(&self) -> &'static str {
        match self.kind.trim().to_ascii_lowercase().as_str() {
            "gallery" => "gallery",
            "video" => "video",
            _ => "auto",
        }
    }
}

/// task_id → 意图。任务线程启动时取走，避免多任务之间串味。
static PENDING: Mutex<Vec<(String, DownloadIntent)>> = Mutex::new(Vec::new());

thread_local! {
    static CURRENT: RefCell<Option<DownloadIntent>> = const { RefCell::new(None) };
}

/// 登记某次任务的意图（同一 task_id 重复登记以最新为准）。
pub fn register(task_id: &str, intent: DownloadIntent) {
    let Ok(mut list) = PENDING.lock() else {
        return;
    };
    list.retain(|(id, _)| id != task_id);
    list.push((task_id.to_string(), intent));
}

/// 任务线程认领意图并挂到线程本地。
pub fn claim(task_id: &str) {
    let intent = {
        let Ok(mut list) = PENDING.lock() else {
            return;
        };
        let hit = list.iter().position(|(id, _)| id == task_id);
        hit.map(|index| list.remove(index).1)
    };
    CURRENT.with(|cell| *cell.borrow_mut() = intent);
}

/// 入库时读取当前意图（克隆，不清除——一次任务可能对应多本）。
pub fn current() -> Option<DownloadIntent> {
    CURRENT.with(|cell| cell.borrow().clone())
}

/// 任务收尾清掉，别影响同线程后续任务。
pub fn clear() {
    CURRENT.with(|cell| *cell.borrow_mut() = None);
}
