//! 1.6.19：下载/解码线程一律降到「低于正常」优先级。
//!
//! 主人反馈「链接下载时浏览网页会卡顿」：8 路并发下载（每张图还各起一个 curl 子进程）
//! 会把 CPU 与磁盘队列塞满，WebView2 的渲染线程排不上队，页面就开始一顿一顿。
//! 把下载线程压到 below-normal，系统的调度器会优先把 CPU 给界面与网页渲染，
//! 下载本身照常跑完，只是不再跟浏览抢。

#[cfg(target_os = "windows")]
pub fn lower_current_thread() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
    };
    unsafe {
        // GetCurrentThread 返回的是伪句柄，不需要也不应该 CloseHandle。
        let handle = GetCurrentThread();
        let _ = SetThreadPriority(handle, THREAD_PRIORITY_BELOW_NORMAL);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn lower_current_thread() {}
