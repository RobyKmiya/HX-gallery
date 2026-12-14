use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use image::{ImageFormat, Rgb, RgbImage};
use uuid::Uuid;
use zip::write::SimpleFileOptions;

use crate::db;
use crate::importer;
use crate::library;
use crate::models::{ArchiveQuery, ImportOptions, TagDraft, TagTranslationInput};

struct Fixture {
    base: PathBuf,
    library: PathBuf,
    source: PathBuf,
    covers: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!("archive-gallery-test-{}", Uuid::new_v4()));
        let library = base.join("library");
        let source = base.join("source");
        let covers = base.join("covers");
        fs::create_dir_all(&library).unwrap();
        fs::create_dir_all(&source).unwrap();
        // 与真实使用顺序一致：先「打开库」（建库 + 迁移 + 建全文索引），再导入/扫描。
        // 导入与扫描现在只开工作连接、不再顺带建库，所以测试夹具必须先初始化。
        db::open_library(&library).expect("初始化测试库失败");
        Self {
            base,
            library,
            source,
            covers,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn png_bytes(color: [u8; 3]) -> Vec<u8> {
    let image = RgbImage::from_pixel(64, 96, Rgb(color));
    let mut bytes = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut bytes), ImageFormat::Png)
        .unwrap();
    bytes
}

fn write_zip(path: &Path, names: &[&str], salt: u8) {
    let file = fs::File::create(path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options =
        SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    for (index, name) in names.iter().enumerate() {
        writer.start_file(*name, options).unwrap();
        writer
            .write_all(&png_bytes([
                (index as u8).wrapping_mul(31).wrapping_add(salt),
                90,
                140,
            ]))
            .unwrap();
    }

    writer.finish().unwrap();
}

fn archive_files(root: &Path) -> Vec<PathBuf> {
    walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| entry.into_path())
        .filter(|path| crate::archive::is_supported_archive(path))
        .collect()
}

#[test]
fn import_scan_and_query_pipeline() {
    let fixture = Fixture::new();

    let zip_a = fixture.source.join("A 画集.cbz");
    let zip_b = fixture.source.join("B 画集.zip");
    let zip_a_copy = fixture.source.join("A 画集 副本.cbz");
    write_zip(&zip_a, &["cover.png", "page2.png"], 20);
    write_zip(&zip_b, &["001.png", "002.png", "003.png"], 80);
    fs::copy(&zip_a, &zip_a_copy).unwrap();

    let mut progress_events = 0usize;
    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip_a.clone(), zip_b.clone()],
        ImportOptions::default(),
        |_| progress_events += 1,
    );

    assert_eq!(report.imported, 2, "errors: {:?}", report.errors);
    assert_eq!(report.skipped, 0);
    assert_eq!(report.failed, 0);
    assert!(progress_events > 0);
    assert_eq!(archive_files(&fixture.library).len(), 2);

    let context = db::open_library(&fixture.library).unwrap();

    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();

    assert_eq!(page.total, 2);
    assert_eq!(page.items.len(), 2);

    let first = &page.items[0];
    let second = &page.items[1];
    assert_eq!(first.title, "A 画集");
    assert_eq!(first.ext, "cbz");
    assert_eq!(first.page_count, 2);
    assert_eq!(first.rating, 60);
    assert!(Path::new(&first.file_path).exists());
    let cover = first.cover_path.as_ref().expect("cover missing");
    assert!(Path::new(cover).exists());
    assert!(cover.ends_with(".jpg"));

    assert_eq!(second.title, "B 画集");
    assert_eq!(second.page_count, 3);
    assert!(!second.missing);

    let zip_b_id = second.id;

    let again = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip_a_copy],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(again.imported, 0);
    assert_eq!(again.skipped, 1);
    assert_eq!(archive_files(&fixture.library).len(), 2);

    fs::remove_file(fixture.library.join("B 画集.zip")).unwrap();
    fs::rename(
        fixture.library.join("A 画集.cbz"),
        fixture.library.join("A 画集-改名.cbz"),
    )
    .unwrap();

    let scan = library::scan_with_covers(&fixture.library, &fixture.covers);
    assert_eq!(scan.found, 1, "scan errors: {:?}", scan.errors);
    assert_eq!(scan.updated, 1);
    assert_eq!(scan.missing, 1);

    let after_scan = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(after_scan.total, 2);
    let missing = after_scan
        .items
        .iter()
        .find(|item| item.file_name == "B 画集.zip")
        .expect("missing row");
    assert!(missing.missing);
    let moved = after_scan
        .items
        .iter()
        .find(|item| item.file_name == "A 画集-改名.cbz")
        .expect("moved row");
    assert!(!moved.missing);
    assert!(Path::new(&moved.file_path).exists());

    fs::copy(
        fixture.source.join("B 画集.zip"),
        fixture.library.join("B 画集.zip"),
    )
    .unwrap();

    let rescan = library::scan_with_covers(&fixture.library, &fixture.covers);
    assert_eq!(rescan.found, 2, "scan errors: {:?}", rescan.errors);
    assert_eq!(rescan.missing, 0);
    let count: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM archives WHERE missing = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);

    db::set_rating(&context.conn, zip_b_id, 95).unwrap();
    assert!(db::set_rating(&context.conn, zip_b_id, 101).is_err());
    assert!(db::set_rating(&context.conn, zip_b_id, -1).is_err());
    assert!(db::set_rating(&context.conn, i64::MAX, 50).is_err());

    let rated = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("rating".to_string()),
            direction: Some("desc".to_string()),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(rated.items[0].rating, 95);
    assert_eq!(rated.items[1].rating, 60);

    let first_page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            page: Some(1),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(first_page.page, 1);
    assert_eq!(first_page.page_size, 12);
    assert_eq!(first_page.total, 2);
}

/// 1.6.26（管理员 12-10）：进度排序里「看过次数多的靠后」，没读完的仍按进度升序。
#[test]
fn progress_sort_puts_often_read_archives_later() {
    let fixture = Fixture::new();
    let unopened = fixture.source.join("没翻过.cbz");
    let once = fixture.source.join("翻过一次.cbz");
    let thrice = fixture.source.join("翻过三次.cbz");
    let done = fixture.source.join("已读完.cbz");
    write_zip(&unopened, &["001.png", "002.png", "003.png", "004.png", "005.png"], 11);
    write_zip(&once, &["001.png", "002.png", "003.png", "004.png", "005.png"], 12);
    write_zip(&thrice, &["001.png", "002.png", "003.png", "004.png", "005.png"], 13);
    write_zip(&done, &["001.png", "002.png", "003.png", "004.png", "005.png"], 14);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![unopened, once, thrice, done],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let id_of = |keyword: &str| {
        all.items
            .iter()
            .find(|item| item.title.contains(keyword))
            .map(|item| item.id)
            .unwrap()
    };

    // 一次没读完：进度 1/5；看过三次：进度 3/5；已读完：5/5
    let once_id = id_of("翻过一次");
    db::record_read(&context.conn, once_id).unwrap();
    db::set_reading_progress(&context.conn, once_id, 1).unwrap();

    let thrice_id = id_of("翻过三次");
    for _ in 0..3 {
        db::record_read(&context.conn, thrice_id).unwrap();
    }
    db::set_reading_progress(&context.conn, thrice_id, 3).unwrap();

    let done_id = id_of("已读完");
    db::record_read(&context.conn, done_id).unwrap();
    db::set_reading_progress(&context.conn, done_id, 5).unwrap();

    let sorted = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("progress".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let order: Vec<&str> = sorted.items.iter().map(|item| item.title.as_str()).collect();
    assert_eq!(
        order,
        vec!["没翻过", "翻过一次", "翻过三次", "已读完"],
        "进度排序：次数少的靠前、读完沉底；实际顺序 {order:?}"
    );
}

#[test]
fn combined_filters_narrow_results() {
    let fixture = Fixture::new();

    let high = fixture.source.join("高分.cbz");
    let low = fixture.source.join("低分.cbz");
    let mid = fixture.source.join("中分.cbz");
    let gone = fixture.source.join("缺失.cbz");
    write_zip(&high, &["001.png", "002.png"], 11);
    write_zip(&low, &["001.png", "002.png", "003.png"], 31);
    write_zip(&mid, &["001.png", "002.png", "003.png", "004.png"], 61);
    write_zip(&gone, &["001.png"], 91);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![high, low, mid, gone],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(all.total, 4);
    let id_of = |keyword: &str| {
        all.items
            .iter()
            .find(|item| item.title.contains(keyword))
            .map(|item| item.id)
            .unwrap()
    };

    db::set_rating(&context.conn, id_of("高分"), 95).unwrap();
    db::set_rating(&context.conn, id_of("低分"), 15).unwrap();
    db::set_rating(&context.conn, id_of("中分"), 50).unwrap();
    db::set_rating(&context.conn, id_of("缺失"), 70).unwrap();
    db::set_reading_progress(&context.conn, id_of("低分"), 3).unwrap();
    db::set_reading_progress(&context.conn, id_of("中分"), 2).unwrap();
    db::set_missing(&context.conn, id_of("缺失"), true).unwrap();
    db::add_tag(&context.conn, id_of("高分"), "风景").unwrap();
    db::add_tag(&context.conn, id_of("中分"), "风景").unwrap();
    let collection = db::create_collection(&context.conn, "专题").unwrap();
    for keyword in ["高分", "中分", "缺失"] {
        db::set_archive_collection(&context.conn, id_of(keyword), collection.id, true).unwrap();
    }

    let titles = |query: ArchiveQuery| {
        library::query_archives(&context.conn, &fixture.library, &fixture.covers, &query)
            .unwrap()
            .items
            .into_iter()
            .map(|item| item.title)
            .collect::<Vec<_>>()
    };

    let rating_only = titles(ArchiveQuery {
        rating_buckets: Some(vec![5]),
        sort: Some("title".to_string()),
        direction: Some("asc".to_string()),
        ..ArchiveQuery::default()
    });
    assert_eq!(rating_only, vec!["高分"]);

    let low_rating = titles(ArchiveQuery {
        rating_buckets: Some(vec![0, 1]),
        ..ArchiveQuery::default()
    });
    assert_eq!(low_rating, vec!["低分"]);

    let finished = titles(ArchiveQuery {
        read_statuses: Some(vec!["finished".to_string()]),
        ..ArchiveQuery::default()
    });
    assert_eq!(finished, vec!["低分"]);

    let unread = titles(ArchiveQuery {
        read_statuses: Some(vec!["unread".to_string()]),
        sort: Some("title".to_string()),
        direction: Some("asc".to_string()),
        ..ArchiveQuery::default()
    });
    assert_eq!(unread, vec!["缺失", "高分"]);

    let reading = titles(ArchiveQuery {
        read_statuses: Some(vec!["reading".to_string()]),
        ..ArchiveQuery::default()
    });
    assert_eq!(reading, vec!["中分"]);

    let missing_only = titles(ArchiveQuery {
        missing_only: Some(true),
        ..ArchiveQuery::default()
    });
    assert_eq!(missing_only, vec!["缺失"]);

    let tag = db::list_tags(&context.conn)
        .unwrap()
        .into_iter()
        .find(|item| item.name == "landscape")
        .unwrap();
    let tagged = titles(ArchiveQuery {
        rating_buckets: Some(vec![3, 5]),
        read_statuses: Some(vec!["unread".to_string(), "reading".to_string()]),
        tag_ids: Some(vec![tag.id]),
        tag_mode: Some("and".to_string()),
        collection_id: Some(collection.id),
        sort: Some("title".to_string()),
        direction: Some("asc".to_string()),
        ..ArchiveQuery::default()
    });
    assert_eq!(tagged, vec!["中分", "高分"]);

    let empty = titles(ArchiveQuery {
        rating_buckets: Some(vec![1]),
        read_statuses: Some(vec!["reading".to_string()]),
        ..ArchiveQuery::default()
    });
    assert!(empty.is_empty());

    let grouped = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            rating_buckets: Some(vec![3, 5]),
            group: Some("rating".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(grouped.total, 2);
    assert_eq!(
        grouped
            .groups
            .unwrap()
            .iter()
            .map(|group| (group.bucket, group.count))
            .collect::<Vec<_>>(),
        vec![(5, 1), (3, 1)]
    );
}

#[test]
fn groups_archives_by_rating() {
    let fixture = Fixture::new();

    let high = fixture.source.join("高分.cbz");
    let mid = fixture.source.join("中分.cbz");
    let none = fixture.source.join("未评分.cbz");
    write_zip(&high, &["001.png"], 11);
    write_zip(&mid, &["001.png"], 51);
    write_zip(&none, &["001.png"], 91);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![high, mid, none],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(all.total, 3, "errors before grouping");
    let id_of = |keyword: &str| {
        all.items
            .iter()
            .find(|item| item.title.contains(keyword))
            .map(|item| item.id)
            .unwrap()
    };
    db::set_rating(&context.conn, id_of("高分"), 95).unwrap();
    db::set_rating(&context.conn, id_of("中分"), 80).unwrap();
    db::set_rating(&context.conn, id_of("未评分"), 0).unwrap();

    let descending = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("rating".to_string()),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(
        descending
            .items
            .iter()
            .map(|item| item.rating)
            .collect::<Vec<_>>(),
        vec![95, 80, 0]
    );
    let groups = descending.groups.expect("grouped page should carry counts");
    assert_eq!(
        groups
            .iter()
            .map(|group| (group.bucket, group.count))
            .collect::<Vec<_>>(),
        vec![(5, 1), (4, 1), (0, 1)]
    );

    let ascending = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("rating".to_string()),
            direction: Some("asc".to_string()),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(
        ascending
            .items
            .iter()
            .map(|item| item.rating)
            .collect::<Vec<_>>(),
        vec![0, 80, 95]
    );
    assert_eq!(
        ascending
            .groups
            .unwrap()
            .iter()
            .map(|group| group.bucket)
            .collect::<Vec<_>>(),
        vec![0, 4, 5]
    );

    let plain = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert!(plain.groups.is_none());
}

#[test]
fn tag_categories_hierarchy_and_grouping() {
    let fixture = Fixture::new();

    for (name, salt) in [("甲.cbz", 13u8), ("乙.cbz", 47), ("丙.cbz", 83)] {
        write_zip(&fixture.source.join(name), &["001.png"], salt);
    }
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );

    let mut context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let id_of = |keyword: &str| {
        all.items
            .iter()
            .find(|item| item.title.contains(keyword))
            .map(|item| item.id)
            .unwrap()
    };

    let tag_a = db::add_tag(&context.conn, id_of("甲"), "A组").unwrap();
    let tag_b = db::add_tag(&context.conn, id_of("甲"), "B组").unwrap();
    db::add_tag(&context.conn, id_of("乙"), "B组").unwrap();

    let root = db::create_tag_category(&context.conn, None, "主题").unwrap();
    assert_eq!(root.path, "主题");
    assert_eq!(root.depth, 0);
    let child = db::create_tag_category(&context.conn, Some("主题"), "画师").unwrap();
    assert_eq!(child.path, "主题/画师");
    assert_eq!(child.parent_id, Some(root.id));
    assert_eq!(child.depth, 1);
    assert!(db::create_tag_category(&context.conn, Some("主题"), "画师").is_err());
    assert!(db::create_tag_category(&context.conn, None, "含/斜杠").is_err());

    let categorized = db::set_tag_category(&context.conn, tag_a.id, Some("主题//画师")).unwrap();
    assert_eq!(categorized.category.as_deref(), Some("主题/画师"));

    let grouped = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("tag".to_string()),
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(
        grouped
            .items
            .iter()
            .map(|item| item.title.clone())
            .collect::<Vec<_>>(),
        vec!["甲", "乙", "丙"]
    );
    assert_eq!(
        grouped
            .items
            .iter()
            .map(|item| item.group_bucket)
            .collect::<Vec<_>>(),
        vec![Some(tag_a.id), Some(tag_b.id), Some(0)]
    );
    assert_eq!(grouped.items[0].group_label.as_deref(), Some("A组"));
    assert_eq!(
        grouped.items[0].group_category.as_deref(),
        Some("主题/画师")
    );
    assert_eq!(grouped.items[1].group_label.as_deref(), Some("B组"));
    assert!(grouped.items[1].group_category.is_none());
    assert!(grouped.items[2].group_label.is_none());

    let groups = grouped.groups.expect("tag grouping should carry counts");
    assert_eq!(
        groups
            .iter()
            .map(|group| (group.bucket, group.count, group.label.clone()))
            .collect::<Vec<_>>(),
        vec![
            (tag_a.id, 1, Some("A组".to_string())),
            (tag_b.id, 1, Some("B组".to_string())),
            (0, 1, None),
        ]
    );
    assert_eq!(groups[0].category.as_deref(), Some("主题/画师"));

    let filtered = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("tag".to_string()),
            tag_ids: Some(vec![tag_b.id]),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(filtered.total, 2);
    assert_eq!(
        filtered
            .items
            .iter()
            .map(|item| item.group_bucket)
            .collect::<Vec<_>>(),
        vec![Some(tag_b.id), Some(tag_b.id)]
    );
    let filtered_groups = filtered.groups.unwrap();
    assert_eq!(filtered_groups.len(), 1);
    assert_eq!(filtered_groups[0].bucket, tag_b.id);
    assert_eq!(filtered_groups[0].count, 2);

    let renamed = db::rename_tag_category(&mut context.conn, "主题/画师", "作者").unwrap();
    assert!(renamed.iter().any(|category| category.path == "主题/作者"));
    let tags = db::list_tags(&context.conn).unwrap();
    let tag_a_row = tags.iter().find(|tag| tag.id == tag_a.id).unwrap();
    assert_eq!(tag_a_row.category.as_deref(), Some("主题/作者"));

    let other = db::create_tag_category(&context.conn, None, "资料").unwrap();
    db::move_tag_category(&mut context.conn, "主题/作者", Some("资料")).unwrap();
    let tags = db::list_tags(&context.conn).unwrap();
    let tag_a_row = tags.iter().find(|tag| tag.id == tag_a.id).unwrap();
    assert_eq!(tag_a_row.category.as_deref(), Some("资料/作者"));
    assert!(db::move_tag_category(&mut context.conn, "资料", Some("资料/作者")).is_err());

    db::move_tag_category(&mut context.conn, "资料/作者", None).unwrap();
    let tags = db::list_tags(&context.conn).unwrap();
    let tag_a_row = tags.iter().find(|tag| tag.id == tag_a.id).unwrap();
    assert_eq!(tag_a_row.category.as_deref(), Some("作者"));

    let remaining = db::delete_tag_category(&mut context.conn, "主题").unwrap();
    assert!(remaining.iter().all(|category| category.path != "主题"));
    assert!(db::delete_tag_category(&mut context.conn, "主题").is_err());

    let cleared = db::set_tag_category(&context.conn, tag_a.id, None).unwrap();
    assert!(cleared.category.is_none());
    assert_eq!(other.path, "资料");
}

#[test]
fn bulk_tag_import_categorizes_and_survives_bad_rows() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("批量标签.cbz");
    write_zip(&zip, &["001.png", "002.png"], 40);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    let oversized = "很".repeat(db::MAX_TAG_NAME + 1);
    let report = db::add_tags_bulk(
        &context.conn,
        archive_id,
        &[
            TagDraft {
                name: "长裙".into(),
                category: Some("角色".into()),
            },
            // 批内重复（大小写不同）只算一次
            TagDraft {
                name: "长裙".into(),
                category: Some("其他".into()),
            },
            TagDraft {
                name: "mountainhan".into(),
                category: Some("作者".into()),
            },
            TagDraft {
                name: "全彩".into(),
                category: None,
            },
            // 超长的那条必须只记失败，不拖累其余三条
            TagDraft {
                name: oversized.clone(),
                category: Some("其他".into()),
            },
        ],
    )
    .unwrap();

    assert_eq!(report.added, 3);
    assert_eq!(report.linked, 3);
    assert_eq!(report.failed.len(), 1);
    assert_eq!(
        report.failed[0].reason,
        format!("标签最多 {} 个字符", db::MAX_TAG_NAME)
    );

    let attached = db::archive_tags(&context.conn, archive_id).unwrap();
    assert_eq!(attached.len(), 3);
    let find = |name: &str| attached.iter().find(|tag| tag.name == name).unwrap();
    assert_eq!(find("长裙").category.as_deref(), Some("角色"));
    assert_eq!(find("mountainhan").category.as_deref(), Some("作者"));
    assert_eq!(find("full color").category, None);

    // 再导一次：不新增、不重复挂、且不覆盖已有分类，只把空的补上。
    let again = db::add_tags_bulk(
        &context.conn,
        archive_id,
        &[
            TagDraft {
                name: "长裙".into(),
                category: Some("其他".into()),
            },
            TagDraft {
                name: "全彩".into(),
                category: Some("其他".into()),
            },
        ],
    )
    .unwrap();

    assert_eq!(again.added, 0);
    assert_eq!(again.existing, 2);
    assert_eq!(again.linked, 0);
    assert_eq!(again.categorized, 1);
    let attached = db::archive_tags(&context.conn, archive_id).unwrap();
    assert_eq!(
        attached
            .iter()
            .find(|tag| tag.name == "长裙")
            .unwrap()
            .category
            .as_deref(),
        Some("角色"),
        "已有分类不能被后续导入覆盖"
    );

    assert!(db::add_tags_bulk(&context.conn, 999_999, &[]).is_err());
}

#[test]
fn tags_and_collections_persist() {
    let fixture = Fixture::new();

    let zip = fixture.source.join("标签测试.cbz");
    write_zip(&zip, &["001.png", "002.png"], 40);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(page.total, 1);
    let archive_id = page.items[0].id;

    let collections = db::list_collections(&context.conn, None).unwrap();
    assert_eq!(collections.len(), 1);
    assert!(collections[0].is_default);
    assert_eq!(collections[0].name, "收藏");
    assert_eq!(collections[0].count, 0);

    let custom = db::create_collection(&context.conn, " 灵感 ").unwrap();
    assert_eq!(custom.name, "灵感");
    assert!(!custom.is_default);
    assert!(db::create_collection(&context.conn, "灵感").is_err());
    assert!(db::create_collection(&context.conn, "   ").is_err());

    db::set_archive_collection(&context.conn, archive_id, custom.id, true).unwrap();
    db::set_archive_collection(&context.conn, archive_id, collections[0].id, true).unwrap();
    db::set_archive_collection(&context.conn, archive_id, custom.id, true).unwrap();
    assert_eq!(
        db::archive_collections(&context.conn, archive_id)
            .unwrap()
            .len(),
        2
    );
    assert!(db::set_archive_collection(&context.conn, archive_id, 999_999, true).is_err());
    assert!(db::set_archive_collection(&context.conn, 999_999, custom.id, true).is_err());

    let filtered = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            collection_id: Some(custom.id),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(filtered.total, 1);

    db::set_archive_collection(&context.conn, archive_id, custom.id, false).unwrap();
    let empty = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            collection_id: Some(custom.id),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(empty.total, 0);

    let tag = db::add_tag(&context.conn, archive_id, "  #风景 ").unwrap();
    // 中文固定词归一到规范英文名，显示时用「风景」这个译名。
    assert_eq!(tag.name, "landscape");
    assert_eq!(tag.translated_name.as_deref(), Some("风景"));
    assert_eq!(tag.count, 1);
    let again = db::add_tag(&context.conn, archive_id, "风景").unwrap();
    assert_eq!(again.id, tag.id);
    assert_eq!(again.count, 1);

    let all_tags = db::list_tags(&context.conn).unwrap();
    assert_eq!(all_tags.len(), 1);
    assert_eq!(all_tags[0].name, "landscape");
    assert_eq!(db::archive_tags(&context.conn, archive_id).unwrap().len(), 1);
    assert!(db::add_tag(&context.conn, 999_999, "孤立").is_err());
    assert!(db::add_tag(&context.conn, archive_id, "   ").is_err());

    db::remove_tag(&context.conn, archive_id, tag.id).unwrap();
    assert!(db::archive_tags(&context.conn, archive_id).unwrap().is_empty());
    let retained = db::list_tags(&context.conn).unwrap();
    assert_eq!(retained.len(), 1, "历史标签应保留供后续编辑");
    assert_eq!(retained[0].count, 0);
}

#[test]
fn migrates_v1_tags_to_translated_schema() {
    let fixture = Fixture::new();
    let gallery = fixture.library.join(".gallery");
    // 该用例要造一个 v1 库，先清掉夹具初始化好的 v7 库。
    let _ = fs::remove_dir_all(&gallery);
    fs::create_dir_all(&gallery).unwrap();

    {
        let connection = rusqlite::Connection::open(gallery.join("library.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE archives (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT,
                    file_name TEXT,
                    note TEXT
                );
                CREATE TABLE collections (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    is_default INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE tags (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    category TEXT
                );
                CREATE TABLE archive_tags (
                    archive_id INTEGER NOT NULL,
                    tag_id INTEGER NOT NULL,
                    PRIMARY KEY (archive_id, tag_id)
                );
                INSERT INTO tags(name) VALUES ('landscape');
                PRAGMA user_version = 1;",
            )
            .unwrap();
    }

    let context = db::open_library(&fixture.library).unwrap();
    let version: i64 = context
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    // 迁移应当一步推到最新版本（当前 v9，含 tag_text 标签搜索列）。
    assert_eq!(version, db::SCHEMA_VERSION);
    let deleted_column: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('archives') WHERE name = 'deleted_at'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(deleted_column, 1);

    let tags = db::list_tags(&context.conn).unwrap();
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].name, "landscape");
    assert_eq!(tags[0].original_name, "landscape");
    assert_eq!(tags[0].translated_name.as_deref(), Some("风景"));
}

#[test]
fn tag_center_translation_filter_and_graph() {
    let fixture = Fixture::new();

    let zip_a = fixture.source.join("图 A.cbz");
    let zip_b = fixture.source.join("图 B.cbz");
    write_zip(&zip_a, &["001.png"], 10);
    write_zip(&zip_b, &["001.png"], 70);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip_a, zip_b],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let archive_a = page.items[0].id;
    let archive_b = page.items[1].id;

    let landscape = db::add_tag(&context.conn, archive_a, "Landscape").unwrap();
    assert_eq!(landscape.translated_name.as_deref(), Some("风景"));
    let sunset = db::add_tag(&context.conn, archive_a, "Sunset").unwrap();
    assert_eq!(sunset.translated_name.as_deref(), Some("日落"));
    let landscape_b = db::add_tag(&context.conn, archive_b, "landscape").unwrap();
    assert_eq!(landscape_b.id, landscape.id);
    assert_eq!(landscape_b.count, 2);

    let graph = db::tag_graph(&context.conn, 1, 300).unwrap();
    assert_eq!(graph.nodes.len(), 2);
    assert_eq!(graph.edges.len(), 1);
    assert_eq!(graph.edges[0].weight, 1);

    let filtered = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            tag_ids: Some(vec![landscape.id]),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(filtered.total, 2);

    let both = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            tag_ids: Some(vec![landscape.id, sunset.id, landscape.id]),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(both.total, 1);

    let unknown = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            tag_ids: Some(vec![999_999]),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(unknown.total, 0);

    let updated = db::update_tag(
        &context.conn,
        landscape.id,
        "Landscape Photography",
        Some("风景摄影"),
    )
    .unwrap();
    assert_eq!(updated.name, "Landscape Photography");
    assert_eq!(updated.translated_name.as_deref(), Some("风景摄影"));
    assert!(db::update_tag(&context.conn, sunset.id, "landscape photography", None).is_err());
    assert!(db::update_tag(&context.conn, 999_999, "不存在", None).is_err());

    db::remove_tag(&context.conn, archive_a, sunset.id).unwrap();
    let retained = db::list_tags(&context.conn).unwrap();
    let sunset_retained = retained.iter().find(|tag| tag.id == sunset.id).unwrap();
    assert_eq!(sunset_retained.count, 0);

    db::delete_tag(&context.conn, landscape.id).unwrap();
    assert!(db::archive_tags(&context.conn, archive_b).unwrap().is_empty());
    assert!(db::delete_tag(&context.conn, landscape.id).is_err());
}

#[test]
fn search_tag_lifecycle_and_collection_management() {
    let fixture = Fixture::new();

    for (name, salt) in [("城市 夜景.cbz", 5u8), ("海边 日落.cbz", 45), ("森林.cbz", 85)] {
        write_zip(&fixture.source.join(name), &["001.png"], salt);
    }
    let inputs = archive_files(&fixture.source);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        inputs,
        ImportOptions::default(),
        |_| {},
    );

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(page.total, 3);
    let id_of = |keyword: &str| {
        page.items
            .iter()
            .find(|item| item.title.contains(keyword))
            .map(|item| item.id)
            .unwrap()
    };
    let city = id_of("城市");
    let sea = id_of("海边");
    let forest = id_of("森林");

    let note = db::set_note(&context.conn, city, Some("雨中的城市夜景")).unwrap();
    assert_eq!(note.as_deref(), Some("雨中的城市夜景"));
    let by_short = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            search: Some("城市".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(by_short.total, 1);
    let by_fts = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            search: Some("城市夜景".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(by_fts.total, 1);
    assert_eq!(by_fts.items[0].note.as_deref(), Some("雨中的城市夜景"));

    let landscape = db::add_tag(&context.conn, city, "Landscape").unwrap();
    let sunset = db::add_tag(&context.conn, sea, "Sunset").unwrap();
    let forest_tag = db::add_tag(&context.conn, forest, "Forest").unwrap();
    assert_eq!(landscape.number, landscape.id);
    assert_eq!(landscape.original_name, "Landscape");

    let any = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            tag_ids: Some(vec![landscape.id, sunset.id]),
            tag_mode: Some("or".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(any.total, 2);

    let excluded = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            tag_ids: Some(vec![landscape.id, sunset.id]),
            tag_mode: Some("exclude".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(excluded.total, 1);
    assert_eq!(excluded.items[0].id, forest);

    let applied = db::set_tag_translations_batch(
        &mut context.conn,
        &[
            TagTranslationInput {
                id: landscape.id,
                translated_name: Some("风景摄影".to_string()),
                source: Some("ai".to_string()),
            },
            TagTranslationInput {
                id: sunset.id,
                translated_name: Some("日落".to_string()),
                source: Some("ai".to_string()),
            },
        ],
    )
    .unwrap();
    assert_eq!(applied, 2);
    let translated = db::list_tags(&context.conn).unwrap();
    let landscape_row = translated.iter().find(|tag| tag.id == landscape.id).unwrap();
    assert_eq!(landscape_row.translated_name.as_deref(), Some("风景摄影"));
    assert_eq!(landscape_row.translation_source.as_deref(), Some("ai"));

    let merged = db::merge_tags(&mut context.conn, &[sunset.id], landscape.id).unwrap();
    assert_eq!(merged.id, landscape.id);
    assert_eq!(merged.count, 2);
    assert!(db::restore_tag(&context.conn, sunset.id).is_err());
    // v14：合并后来源标签物理删除，名字变成目标标签的别名（可搜、可查、可还原）
    assert!(
        merged
            .aliases
            .iter()
            .any(|alias| alias.eq_ignore_ascii_case("Sunset")),
        "合并后应有别名 Sunset，实际：{:?}",
        merged.aliases
    );
    assert_eq!(
        db::resolve_alias(&context.conn, "Sunset").unwrap(),
        Some(landscape.id)
    );
    assert!(
        db::list_tags(&context.conn)
            .unwrap()
            .iter()
            .all(|tag| tag.id != sunset.id),
        "来源标签行应已删除"
    );

    db::delete_tag(&context.conn, forest_tag.id).unwrap();
    assert!(db::archive_tags(&context.conn, forest).unwrap().is_empty());
    assert!(db::list_deleted_tags(&context.conn)
        .unwrap()
        .iter()
        .any(|tag| tag.id == forest_tag.id));
    let restored = db::restore_tag(&context.conn, forest_tag.id).unwrap();
    assert_eq!(restored.id, forest_tag.id);
    assert_eq!(db::archive_tags(&context.conn, forest).unwrap().len(), 1);

    let collections = db::list_collections(&context.conn, Some(&fixture.covers)).unwrap();
    let default_collection = collections.iter().find(|item| item.is_default).unwrap();
    let custom = db::create_collection(&context.conn, "测试收藏").unwrap();
    let renamed = db::rename_collection(&context.conn, custom.id, "重命名收藏").unwrap();
    assert_eq!(renamed.name, "重命名收藏");
    assert!(db::rename_collection(&context.conn, custom.id, "收藏").is_err());

    let added = db::add_archives_to_collection(
        &mut context.conn,
        custom.id,
        &[city, sea, forest, city],
    )
    .unwrap();
    assert_eq!(added, 3);
    let added_again =
        db::add_archives_to_collection(&mut context.conn, custom.id, &[city]).unwrap();
    assert_eq!(added_again, 0);

    let covered = db::set_collection_cover(&context.conn, custom.id, Some(city)).unwrap();
    assert_eq!(covered.cover_archive_id, Some(city));
    let listed = db::list_collections(&context.conn, Some(&fixture.covers)).unwrap();
    assert!(listed
        .iter()
        .find(|item| item.id == custom.id)
        .unwrap()
        .cover_path
        .is_some());
    assert!(db::set_collection_cover(&context.conn, custom.id, Some(999_999)).is_err());

    db::reorder_collections(&mut context.conn, &[custom.id, default_collection.id]).unwrap();
    let ordered = db::list_collections(&context.conn, None).unwrap();
    assert_eq!(ordered[0].id, default_collection.id, "默认收藏夹始终排在最前");

    db::delete_collection(&context.conn, custom.id).unwrap();
    assert!(db::delete_collection(&context.conn, default_collection.id).is_err());
    assert!(db::list_collections(&context.conn, None)
        .unwrap()
        .iter()
        .all(|item| item.id != custom.id));

    let trash = db::list_deleted_collections(&context.conn, None).unwrap();
    let trashed = trash
        .iter()
        .find(|item| item.id == custom.id)
        .expect("deleted collection should be in trash");
    assert_eq!(trashed.count, 3);
    assert!(trashed.deleted_at.is_some());
    assert!(db::create_collection(&context.conn, "重命名收藏").is_err());
    assert!(db::rename_collection(&context.conn, custom.id, "回收站改名").is_err());

    let restored = db::restore_collection(&context.conn, custom.id, None).unwrap();
    assert_eq!(restored.count, 3);
    assert!(restored.deleted_at.is_none());
    assert!(db::restore_collection(&context.conn, custom.id, None).is_err());
    assert!(db::list_collections(&context.conn, None)
        .unwrap()
        .iter()
        .any(|item| item.id == custom.id));

    db::delete_collection(&context.conn, custom.id).unwrap();
    db::purge_collection(&context.conn, custom.id).unwrap();
    assert!(db::purge_collection(&context.conn, custom.id).is_err());
    assert!(db::restore_collection(&context.conn, custom.id, None).is_err());
    assert!(db::purge_collection(&context.conn, default_collection.id).is_err());
    let recreated = db::create_collection(&context.conn, "重命名收藏").unwrap();
    assert_ne!(recreated.id, custom.id);
}

#[test]
fn group_archives_by_collection() {
    let fixture = Fixture::new();
    for (name, salt) in [("甲.cbz", 17u8), ("乙.cbz", 29), ("丙.cbz", 41), ("丁.cbz", 53)] {
        write_zip(&fixture.source.join(name), &["001.png"], salt);
    }
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let id_of = |title: &str| {
        all.items
            .iter()
            .find(|item| item.title == title)
            .unwrap()
            .id
    };

    let default_collection = db::list_collections(&context.conn, None).unwrap();
    let default_collection = default_collection
        .iter()
        .find(|collection| collection.is_default)
        .unwrap();
    let featured = db::create_collection(&context.conn, "精选").unwrap();
    let later = db::create_collection(&context.conn, "稍后").unwrap();

    db::set_archive_collection(&context.conn, id_of("甲"), featured.id, true).unwrap();
    db::set_archive_collection(&context.conn, id_of("甲"), later.id, true).unwrap();
    db::set_archive_collection(&context.conn, id_of("乙"), default_collection.id, true).unwrap();
    db::set_archive_collection(&context.conn, id_of("丙"), later.id, true).unwrap();

    let grouped = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("collection".to_string()),
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(
        grouped
            .items
            .iter()
            .map(|item| item.title.clone())
            .collect::<Vec<_>>(),
        vec!["乙", "甲", "丙", "丁"]
    );
    assert_eq!(
        grouped
            .items
            .iter()
            .map(|item| item.group_bucket)
            .collect::<Vec<_>>(),
        vec![
            Some(default_collection.id),
            Some(featured.id),
            Some(later.id),
            Some(0)
        ]
    );
    assert_eq!(grouped.items[0].group_label.as_deref(), Some("收藏"));
    assert_eq!(grouped.items[1].group_label.as_deref(), Some("精选"));
    assert_eq!(grouped.items[2].group_label.as_deref(), Some("稍后"));
    assert!(grouped.items[3].group_label.is_none());
    assert!(grouped.items[1].group_category.is_none());

    let groups = grouped.groups.expect("collection grouping should carry counts");
    assert_eq!(
        groups
            .iter()
            .map(|group| (group.bucket, group.count, group.label.clone()))
            .collect::<Vec<_>>(),
        vec![
            (default_collection.id, 1, Some("收藏".to_string())),
            (featured.id, 1, Some("精选".to_string())),
            (later.id, 1, Some("稍后".to_string())),
            (0, 1, None),
        ]
    );

    let filtered = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            group: Some("collection".to_string()),
            collection_id: Some(later.id),
            page_size: Some(12),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(filtered.total, 2);
    assert_eq!(
        filtered
            .items
            .iter()
            .map(|item| item.group_bucket)
            .collect::<Vec<_>>(),
        vec![Some(later.id), Some(later.id)]
    );
    let filtered_groups = filtered.groups.unwrap();
    assert_eq!(filtered_groups.len(), 1);
    assert_eq!(filtered_groups[0].bucket, later.id);
    assert_eq!(filtered_groups[0].count, 2);
}

#[test]
fn recent_reading_sort_keeps_unread_last() {
    let fixture = Fixture::new();
    for (name, salt) in [("甲.cbz", 11u8), ("乙.cbz", 22), ("丙.cbz", 33)] {
        write_zip(&fixture.source.join(name), &["01.png", "02.png"], salt);
    }

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 3, "errors: {:?}", report.errors);

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("title".to_string()),
            direction: Some("asc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    let id_of = |title: &str| {
        page.items
            .iter()
            .find(|item| item.title == title)
            .unwrap()
            .id
    };
    let (jia, yi, bing) = (id_of("甲"), id_of("乙"), id_of("丙"));
    assert!(page.items.iter().all(|item| item.last_read_at.is_none()));

    context
        .conn
        .execute(
            "UPDATE archives SET last_read_at = 1000, last_page = 1 WHERE id = ?1",
            [jia],
        )
        .unwrap();
    context
        .conn
        .execute(
            "UPDATE archives SET last_read_at = 2000, last_page = 2 WHERE id = ?1",
            [yi],
        )
        .unwrap();

    let titles = |query: ArchiveQuery| {
        library::query_archives(&context.conn, &fixture.library, &fixture.covers, &query)
            .unwrap()
            .items
            .into_iter()
            .map(|item| item.title)
            .collect::<Vec<_>>()
    };

    let recent = titles(ArchiveQuery {
        sort: Some("last_read_at".to_string()),
        direction: Some("desc".to_string()),
        ..ArchiveQuery::default()
    });
    assert_eq!(recent, ["乙", "甲", "丙"]);

    let oldest = titles(ArchiveQuery {
        sort: Some("last_read_at".to_string()),
        direction: Some("asc".to_string()),
        ..ArchiveQuery::default()
    });
    assert_eq!(oldest, ["甲", "乙", "丙"]);

    let cards = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery {
            sort: Some("last_read_at".to_string()),
            direction: Some("desc".to_string()),
            ..ArchiveQuery::default()
        },
    )
    .unwrap();
    assert_eq!(cards.items[0].last_page, 2);
    assert_eq!(cards.items[0].last_read_at, Some(2000));
    assert!(cards.items[2].last_read_at.is_none());
    assert_eq!(cards.items[2].last_page, 0);
    assert!(bing > 0);
}

/**
 * 1.4.22（管理员点名「新增排序方式：进度排序，看的越少的画廊排越前，
 * 实时更新排序（启动时），100%以上之后默认按看的越早的越后的顺序」）。
 *
 * 钉住三层键序：
 * 1. 没读过的排最前（进度 0）；
 * 2. 读了一部分的按进度比例升序（看得越少越靠前）；
 * 3. 读完的（last_page >= page_count）沉底，不管 direction 怎么传；
 * 4. 同进度的按最近阅读时间降序（读得越早的越靠后）。
 */
#[test]
fn progress_sort_puts_least_read_first_and_finished_last() {
    let fixture = Fixture::new();
    // 每本 2 页，方便构造「读了一半」和「读完」。
    for (name, salt) in [
        ("未读.cbz", 11u8),
        ("半本.cbz", 22),
        ("读完.cbz", 33),
        ("刚读一点.cbz", 44),
    ] {
        write_zip(&fixture.source.join(name), &["01.png", "02.png"], salt);
    }

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 4, "errors: {:?}", report.errors);

    let context = db::open_library(&fixture.library).unwrap();
    let id_of = |title: &str| -> i64 {
        context
            .conn
            .query_row(
                "SELECT id FROM archives WHERE title = ?1",
                [title],
                |row| row.get(0),
            )
            .unwrap()
    };

    // 半本：读了 1/2，最近读过（时间 3000）。
    context
        .conn
        .execute(
            "UPDATE archives SET last_read_at = 3000, last_page = 1, page_count = 2 WHERE id = ?1",
            [id_of("半本")],
        )
        .unwrap();
    // 读完：2/2，读得最早（时间 1000）——应该沉底。
    context
        .conn
        .execute(
            "UPDATE archives SET last_read_at = 1000, last_page = 2, page_count = 2 WHERE id = ?1",
            [id_of("读完")],
        )
        .unwrap();
    // 刚读一点：1/4，读得最晚（时间 5000）——进度最小，排最前。
    context
        .conn
        .execute(
            "UPDATE archives SET last_read_at = 5000, last_page = 1, page_count = 4 WHERE id = ?1",
            [id_of("刚读一点")],
        )
        .unwrap();

    let titles = |direction: &str| {
        library::query_archives(
            &context.conn,
            &fixture.library,
            &fixture.covers,
            &ArchiveQuery {
                sort: Some("progress".to_string()),
                direction: Some(direction.to_string()),
                ..ArchiveQuery::default()
            },
        )
        .unwrap()
        .items
        .into_iter()
        .map(|item| item.title)
        .collect::<Vec<_>>()
    };

    // 期望：未读(0) → 刚读一点(1/4) → 半本(1/2) → 读完(沉底)。
    let expected = ["未读", "刚读一点", "半本", "读完"];
    assert_eq!(titles("asc"), expected);
    // 进度排序的键序是固定的，direction 不该把它翻过来。
    assert_eq!(titles("desc"), expected);
}

#[test]
fn reader_reads_pages_and_persists_progress() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("Reader.cbz");
    write_zip(
        &zip,
        &["10.png", "2.png", "page1.png", "._hidden.png", "notes.txt"],
        30,
    );

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 1, "errors: {:?}", report.errors);

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    let source = db::archive_source(&context.conn, archive_id).unwrap();
    let path = fixture.library.join(&source.rel_path);

    let info = crate::reader::reader_info(&path, 0).unwrap();
    assert_eq!(info.page_count, 3);
    assert_eq!(info.last_page, 0);

    // 正在显示的那一页传 pin=true：预取邻页时不能被挤掉。
    let first = crate::reader::read_page(&path, 0, true).unwrap();
    assert_eq!(first.name, "2.png");
    assert!(!first.version.is_empty(), "版本号用于前端缓存 URL");
    assert!(first.bytes > 0);

    // 页面字节留在后端缓存里，前端只按 URL 取图，不再走 base64 IPC。
    let payload = crate::reader::cached_page(&path, 0).expect("读过的页应已预热");
    assert_eq!(payload.mime, "image/png");
    assert!(!payload.bytes.is_empty());
    assert!(
        crate::reader::cached_page(&path, 2).is_none(),
        "没读过的页不应出现在缓存里"
    );

    let last = crate::reader::read_page(&path, 2, false).unwrap();
    assert_eq!(last.name, "page1.png");
    assert!(crate::reader::read_page(&path, 3, false).is_err());
    assert!(crate::reader::read_page(&path, -1, false).is_err());

    let thumb = crate::reader::read_thumbnail(&path, 0, Some(96)).unwrap();
    assert_eq!(thumb.name, "2.png");
    assert!(thumb.data_url.starts_with("data:image/jpeg;base64,"));
    let fallback = crate::reader::read_thumbnail(&path, 1, None).unwrap();
    assert!(fallback.data_url.starts_with("data:image/jpeg;base64,"));
    assert!(crate::reader::read_thumbnail(&path, 9, Some(96)).is_err());

    db::set_reading_progress(&context.conn, archive_id, 2).unwrap();
    let source = db::archive_source(&context.conn, archive_id).unwrap();
    assert_eq!(source.last_page, 2);
    assert!(source.missing == false);

    let refreshed = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let card = refreshed
        .items
        .iter()
        .find(|item| item.id == archive_id)
        .unwrap();
    assert_eq!(card.last_page, 2);
    assert!(card.last_read_at.is_some());
    let resumed = crate::reader::reader_info(&path, source.last_page).unwrap();
    assert_eq!(resumed.last_page, 2);

    let over = crate::reader::reader_info(&path, 99).unwrap();
    assert_eq!(over.last_page, 3);

    let bookmark = db::add_reader_bookmark(&context.conn, archive_id, 2).unwrap();
    assert_eq!(bookmark.page, 2);
    let repeated = db::add_reader_bookmark(&context.conn, archive_id, 2).unwrap();
    assert_eq!(repeated.id, bookmark.id);
    let bookmarks = db::reader_bookmarks(&context.conn, archive_id).unwrap();
    assert_eq!(bookmarks.len(), 1);
    assert_eq!(bookmarks[0].page, 2);
    assert!(db::add_reader_bookmark(&context.conn, archive_id, 0).is_err());
    assert!(db::add_reader_bookmark(&context.conn, archive_id, 4).is_err());

    db::remove_reader_bookmark(&context.conn, archive_id, bookmark.id).unwrap();
    assert!(db::reader_bookmarks(&context.conn, archive_id)
        .unwrap()
        .is_empty());
    assert!(db::remove_reader_bookmark(&context.conn, archive_id, bookmark.id).is_err());
}

#[test]
fn archive_trash_lifecycle() {
    let fixture = Fixture::new();
    for (name, salt) in [("甲.cbz", 71u8), ("乙.cbz", 83), ("丙.cbz", 97)] {
        write_zip(&fixture.source.join(name), &["001.png", "002.png"], salt);
    }
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let id_of = |title: &str| {
        page.items
            .iter()
            .find(|item| item.title == title)
            .unwrap()
            .id
    };
    let target = id_of("甲");
    let keep = id_of("乙");

    let collection = db::create_collection(&context.conn, "回收测试").unwrap();
    for id in [target, keep, id_of("丙")] {
        db::set_archive_collection(&context.conn, id, collection.id, true).unwrap();
    }
    let tag = db::add_tag(&context.conn, target, "回收站标签").unwrap();

    db::delete_archive(&context.conn, target).unwrap();
    assert!(db::delete_archive(&context.conn, target).is_err());

    let visible = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(visible.total, 2);
    assert!(visible.items.iter().all(|item| item.id != target));

    let (count, _, _) = db::stats(&context.conn).unwrap();
    assert_eq!(count, 2);
    let collections = db::list_collections(&context.conn, Some(&fixture.covers)).unwrap();
    let trash_collection = collections
        .iter()
        .find(|item| item.id == collection.id)
        .unwrap();
    assert_eq!(trash_collection.count, 2);
    let tags = db::list_tags(&context.conn).unwrap();
    let trash_tag = tags.iter().find(|item| item.id == tag.id).unwrap();
    assert_eq!(trash_tag.count, 0);

    let trashed = db::list_deleted_archives(&context.conn, Some(&fixture.covers)).unwrap();
    assert_eq!(trashed.len(), 1);
    assert_eq!(trashed[0].id, target);
    assert_eq!(trashed[0].title, "甲");
    assert_eq!(trashed[0].page_count, 2);
    assert!(trashed[0].deleted_at > 0);
    assert!(db::set_rating(&context.conn, target, 90).is_err());
    assert!(db::add_tag(&context.conn, target, "不允许").is_err());
    assert!(db::set_reading_progress(&context.conn, target, 1).is_err());

    db::restore_archive(&context.conn, target).unwrap();
    assert!(db::restore_archive(&context.conn, target).is_err());
    let restored = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(restored.total, 3);
    let collections = db::list_collections(&context.conn, Some(&fixture.covers)).unwrap();
    let trash_collection = collections
        .iter()
        .find(|item| item.id == collection.id)
        .unwrap();
    assert_eq!(trash_collection.count, 3);
    let tags = db::list_tags(&context.conn).unwrap();
    let trash_tag = tags.iter().find(|item| item.id == tag.id).unwrap();
    assert_eq!(trash_tag.count, 1);
    assert!(db::list_deleted_archives(&context.conn, None).unwrap().is_empty());

    db::delete_archive(&context.conn, target).unwrap();
    assert!(db::purge_archive(&context.conn, keep).is_err());
    db::purge_archive(&context.conn, target).unwrap();
    assert!(db::list_deleted_archives(&context.conn, None).unwrap().is_empty());
    let final_page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(final_page.total, 2);
    let links: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM collection_archives WHERE archive_id = ?1",
            [target],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(links, 0);
    let tag_links: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM archive_tags WHERE archive_id = ?1",
            [target],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tag_links, 0);
}

#[test]
fn scan_marks_missing_in_one_batch_and_is_idempotent() {
    let fixture = Fixture::new();
    let zip_a = fixture.source.join("A.cbz");
    let zip_b = fixture.source.join("B.cbz");
    write_zip(&zip_a, &["001.png"], 3);
    write_zip(&zip_b, &["001.png"], 4);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip_a, zip_b],
        ImportOptions::default(),
        |_| {},
    );

    let mut files = archive_files(&fixture.library);
    files.sort();
    assert_eq!(files.len(), 2);
    fs::remove_file(&files[0]).unwrap();

    let first = library::scan_with_covers(&fixture.library, &fixture.covers);
    assert_eq!(
        first.missing, 1,
        "第一次扫描应标记 1 个缺失：{}",
        first.message
    );

    // 已经标记过的不应重复计数（批量标记语句带 missing = 0 条件）
    let second = library::scan_with_covers(&fixture.library, &fixture.covers);
    assert_eq!(
        second.missing, 0,
        "第二次扫描不应重复标记：{}",
        second.message
    );
}

#[test]
fn worker_connection_requires_initialized_library() {
    let fixture = Fixture::new();
    fs::remove_dir_all(fixture.library.join(".gallery")).unwrap();

    // 导入/扫描只开工作连接，不再顺带建库：未初始化的目录必须明确报错，
    // 而不是在任意路径下悄悄生成 .gallery/library.db。
    let error = db::open_worker_connection(&fixture.library).unwrap_err();
    assert!(
        error.contains("已初始化的画廊库"),
        "意外的错误信息：{error}"
    );
}

#[test]
fn library_json_with_unsafe_id_is_regenerated() {
    let fixture = Fixture::new();
    let path = fixture.library.join(".gallery").join("library.json");
    let raw = fs::read_to_string(&path).unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap();
    // library_id 会被拼进封面缓存目录，含 .. 时可以写出缓存目录之外
    value["library_id"] = serde_json::json!("../../escape");
    fs::write(&path, serde_json::to_string_pretty(&value).unwrap()).unwrap();

    let context = db::open_library(&fixture.library).unwrap();
    assert!(
        !context.library_id.contains("..") && !context.library_id.contains('/'),
        "library_id 未被清洗：{}",
        context.library_id
    );
    assert!(
        context
            .library_id
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() || ch == '-')
    );
}

#[test]
fn migration_creates_indexes_for_the_sort_dropdown() {
    // 「页数」「最近阅读」两个排序键原来没有索引，深翻页要整表排序后再 OFFSET。
    let fixture = Fixture::new();
    let context = db::open_library(&fixture.library).unwrap();
    let indexed: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'index'
               AND name IN ('idx_archives_page_count', 'idx_archives_last_read_at')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(indexed, 2);
}

#[test]
fn archive_query_rejects_unknown_field_typos() {
    // 字段名拼错（pageSize -> pagesize）必须报错，而不是静默取默认值后
    // 表现成「筛选没生效」。
    let error = serde_json::from_str::<ArchiveQuery>(r#"{"pagesize": 24}"#).unwrap_err();
    assert!(error.to_string().contains("unknown field"), "{error}");
    assert!(serde_json::from_str::<ArchiveQuery>(r#"{"pageSize": 24}"#).is_ok());
}

#[test]
fn concurrent_writes_wait_for_the_lock_instead_of_failing() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let fixture = Fixture::new();
    let holder_path = fixture.library.clone();
    let (locked_tx, locked_rx) = mpsc::channel();
    let (commit_tx, commit_rx) = mpsc::channel::<Instant>();

    // 另一条连接先拿走写锁并持有 700ms。
    // 用 channel 握手而不是 sleep 固定时长：机器负载高时（并行跑测试、后台在编译）
    // 占锁线程可能 120ms 还没跑到 INSERT，主线程就会立刻拿到锁、误判「没有等待」，
    // 所以改成「占锁线程确认拿到锁之后再放主线程去抢」。
    let holder = std::thread::spawn(move || {
        let connection = db::open_worker_connection(&holder_path).unwrap();
        let transaction = db::begin_write(&connection).unwrap();
        transaction
            .execute(
                "INSERT INTO collections(name, is_default, created_at, sort_order)
                 VALUES('占用中的收藏', 0, 0, 99)",
                [],
            )
            .unwrap();
        locked_tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(700));
        let commit_at = Instant::now();
        transaction.commit().unwrap();
        commit_tx.send(commit_at).unwrap();
    });

    locked_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("占锁线程没能及时拿到写锁");

    // 计时断言（waited >= 300ms）在构建高负载下会误判：主线程从收到信号到
    // 开始抢锁本身可能延迟几百毫秒，等出来的时长就被压到阈值以下。
    // 改成验证真正的性质——主线程拿到锁的时刻必须晚于占锁线程 commit 的时刻。
    // 为保证「确实在持锁窗口内发起过抢锁」，把抢锁放并行线程立刻启动。
    let other = db::open_worker_connection(&fixture.library).unwrap();
    let attempt = std::thread::spawn(move || {
        let started = Instant::now();
        let transaction = db::begin_write(&other)
            .expect("应当等待写锁，而不是立刻报 database is locked");
        let acquired_at = Instant::now();
        let waited = started.elapsed();
        transaction.rollback().unwrap();
        (waited, acquired_at)
    });

    let (waited, acquired_at) = attempt.join().unwrap();
    let commit_at = commit_rx.recv().expect("占锁线程没有报告提交时刻");
    holder.join().unwrap();

    assert!(
        acquired_at >= commit_at,
        "主线程在占锁线程提交之前就拿到了写锁，等待形同虚设：等了 {waited:?}"
    );
    assert!(
        waited >= Duration::from_millis(50),
        "抢锁几乎瞬间成功，说明测试时序本身不对：{waited:?}"
    );
}

#[test]
#[ignore = "性能基线，需手动运行：cargo test --lib -- --ignored bench_open_and_deep_paging --nocapture"]
fn bench_open_and_deep_paging() {
    use std::time::Instant;

    let fixture = Fixture::new();
    let context = db::open_library(&fixture.library).unwrap();

    let transaction = db::begin_write(&context.conn).unwrap();
    for index in 0..10_000i64 {
        transaction
            .execute(
                "INSERT INTO archives
                   (rel_path, file_name, ext, file_size, file_mtime, page_count, title, rating, added_at)
                 VALUES (?1, ?2, 'zip', 4096, 0, 12, ?3, 60, ?4)",
                rusqlite::params![
                    format!("dir/{index}.zip"),
                    format!("画集 {index}.zip"),
                    format!("标题 {index}"),
                    index
                ],
            )
            .unwrap();
    }
    transaction.commit().unwrap();

    let started = Instant::now();
    let reopened = db::open_library(&fixture.library).unwrap();
    println!(
        "open_library（含迁移检查 + 全文索引完整性检查，1 万条）: {:?}",
        started.elapsed()
    );

    let started = Instant::now();
    let worker = db::open_worker_connection(&fixture.library).unwrap();
    println!(
        "open_worker_connection（仅连接 + PRAGMA）: {:?}",
        started.elapsed()
    );
    drop(worker);

    let first = ArchiveQuery {
        page: Some(1),
        page_size: Some(48),
        ..Default::default()
    };
    let started = Instant::now();
    let page =
        library::query_archives(&reopened.conn, &fixture.library, &fixture.covers, &first).unwrap();
    println!(
        "第 1 页：{} 条 / total={}，{:?}",
        page.items.len(),
        page.total,
        started.elapsed()
    );

    let deep = ArchiveQuery {
        page: Some(200),
        page_size: Some(48),
        ..Default::default()
    };
    let started = Instant::now();
    let page =
        library::query_archives(&reopened.conn, &fixture.library, &fixture.covers, &deep).unwrap();
    println!(
        "第 200 页（OFFSET 9552）：{} 条，{:?}",
        page.items.len(),
        started.elapsed()
    );
}

#[test]
fn import_stage_preview_and_tags_on_import() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("A 画集.cbz");
    write_zip(&zip, &["cover.png", "page2.png", "page3.png"], 12);

    // 暂存：拖进来的是目录，应展开成 1 本；页数走 zip 中央目录，不解码封面。
    let (staged, errors) = importer::gather_inputs(
        &fixture.library,
        std::slice::from_ref(&fixture.source),
    );
    assert!(errors.is_empty(), "errors: {errors:?}");
    assert_eq!(staged.len(), 1);
    assert!(!staged[0].in_library, "源目录在库外");
    assert!(staged[0].issue.is_none());
    assert_eq!(crate::archive::count_pages(&zip).unwrap(), 3);

    // 导入时直接把标签挂上，分类不存在就建出来。
    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip.clone()],
        ImportOptions {
            add_to_collection: None,
            preserve_structure: None,
            path_tags: Vec::new(),
                passwords: Vec::new(),
            tags: vec![
                TagDraft {
                    name: "胡桃".into(),
                    category: Some("角色/原神".into()),
                },
                TagDraft {
                    name: "全彩".into(),
                    category: Some("其他".into()),
                },
            ],
        },
        |_| {},
    );
    assert_eq!(report.imported, 1, "errors: {:?}", report.errors);
    assert!(report.errors.is_empty(), "tags: {:?}", report.errors);

    let context = db::open_library(&fixture.library).unwrap();
    let page =
        library::query_archives(&context.conn, &fixture.library, &fixture.covers, &ArchiveQuery::default())
            .unwrap();
    let archive_id = page.items[0].id;

    let attached = db::archive_tags(&context.conn, archive_id).unwrap();
    assert_eq!(attached.len(), 2, "标签应随导入一起挂上");
    let find = |name: &str| attached.iter().find(|tag| tag.name == name).unwrap();
    assert!(
        find("胡桃")
            .category
            .as_deref()
            .unwrap_or_default()
            .starts_with("角色"),
        "显式路径应落进角色大类"
    );
    assert_eq!(find("full color").category.as_deref(), Some("其他"));

    // 「疑似重复」只看同名同大小，命中后导入流程自己还会按内容哈希复核。
    let size = fs::metadata(&zip).unwrap().len() as i64;
    assert!(db::has_similar_archive(&context.conn, "A 画集.cbz", size).unwrap());
    assert!(!db::has_similar_archive(&context.conn, "A 画集.cbz", size + 1).unwrap());

    // 再导一次同一本：不复制、不重复建记录，但面板里新填的标签要补到已有记录上。
    let again = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions {
            tags: vec![TagDraft {
                name: "补的标签".into(),
                category: None,
            }],
            ..Default::default()
        },
        |_| {},
    );
    assert_eq!(again.imported, 0);
    assert_eq!(again.skipped, 1, "errors: {:?}", again.errors);
    let attached = db::archive_tags(&context.conn, archive_id).unwrap();
    assert!(
        attached.iter().any(|tag| tag.name == "补的标签"),
        "重复导入时标签应补到已有画集上"
    );
}

/// v8 迁移必须给老库补上 read_count / tags.weight 与两张待看目录表。
#[test]
fn migration_v8_adds_read_count_and_queues() {
    let fixture = Fixture::new();
    let context = db::open_library(&fixture.library).unwrap();

    for (table, column) in [("archives", "read_count"), ("tags", "weight")] {
        let count: i64 = context
            .conn
            .query_row(
                &format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1"),
                [column],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "{table}.{column} 未建出来");
    }

    let tables: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name IN ('queues', 'queue_archives')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tables, 2, "待看目录表未建出来");

    let version: i64 = context
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, db::SCHEMA_VERSION);
}

/// v9 → v10：老库必须补出散图收藏夹的两张表。
///
/// 2026-11-21 线上事故复现：v10 的建表语句确实写进了 `upgrade_schema`，但
/// `SCHEMA_VERSION` 忘了从 9 抬到 10，老库 `version == SCHEMA_VERSION` 直接把
/// 迁移整段跳过，点「新建散图区」就报 `no such table: image_collections`。
/// 这里把库伪造成事故现场（表没有、版本号仍是 9）再开一次库。
#[test]
fn migration_v10_creates_loose_image_tables() {
    let fixture = Fixture::new();
    {
        let context = db::open_library(&fixture.library).unwrap();
        context
            .conn
            .execute_batch(
                "DROP TABLE IF EXISTS image_records;
                 DROP TABLE IF EXISTS image_collections;
                 PRAGMA user_version = 9;",
            )
            .unwrap();
    }

    let context = db::open_library(&fixture.library).unwrap();
    let tables: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name IN ('image_collections', 'image_records')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tables, 2, "散图收藏夹表未建出来");

    let version: i64 = context
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, db::SCHEMA_VERSION);
}

/// 中文固定词标签要归一到规范英文名，并带出中文译名（管理员 2026-11-22）。
#[test]
fn chinese_fixed_tags_unify_to_canonical_english() {
    let fixture = Fixture::new();
    {
        let context = db::open_library(&fixture.library).unwrap();
        // 绕过 add_tag 的归一，模拟历史遗留的中文标签
        context
            .conn
            .execute(
                "INSERT INTO tags(name, original_name) VALUES ('巨乳', '巨乳')",
                [],
            )
            .unwrap();
    }

    let context = db::open_library(&fixture.library).unwrap();
    let tags = db::list_tags(&context.conn).unwrap();
    let tag = tags
        .iter()
        .find(|tag| tag.name == "big breasts")
        .expect("中文标签应改成规范英文名");
    assert_eq!(tag.translated_name.as_deref(), Some("巨乳"));
    assert!(
        !tags.iter().any(|tag| tag.name == "巨乳"),
        "旧的中文名不应再独立存在"
    );
}

/// 合集：建好后成员从主网格消失、由合集卡代表；拆散后成员回到网格。
#[test]
fn series_hides_members_and_dissolves_back() {
    let fixture = Fixture::new();
    let a = fixture.source.join("第一话.cbz");
    let b = fixture.source.join("第二话.cbz");
    let c = fixture.source.join("番外.cbz");
    write_zip(&a, &["001.png", "002.png"], 12);
    write_zip(&b, &["001.png", "002.png", "003.png"], 22);
    write_zip(&c, &["001.png"], 32);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![a, b, c],
        ImportOptions::default(),
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(page.total, 3);
    assert!(page.series.as_ref().map_or(true, |list| list.is_empty()));

    let ids: Vec<i64> = page.items.iter().map(|item| item.id).collect();
    let series_id = crate::series::create_series(&context.conn, "测试连载", &[ids[0], ids[1]])
        .expect("建合集应成功");

    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(page.total, 1, "成员应从主网格拿掉，只剩未入合集的那本");
    let series_list = page.series.expect("第 1 页应带回合集");
    assert_eq!(series_list.len(), 1);
    assert_eq!(series_list[0].item_count, 2);
    assert_eq!(series_list[0].items[0].archive_id, ids[0], "顺序按入合集时给的来");

    // 改集数标签 + 调序
    crate::series::set_label(&context.conn, series_id, ids[0], Some("第一话")).unwrap();
    crate::series::reorder(&context.conn, series_id, &[ids[1], ids[0]]).unwrap();
    let items = crate::series::list_items(&context.conn, &fixture.covers, series_id).unwrap();
    assert_eq!(items[0].archive_id, ids[1]);
    assert_eq!(items[1].label.as_deref(), Some("第一话"));

    // 同一本不能进第二个合集
    let again = crate::series::create_series(&context.conn, "另一个", &[ids[0]]);
    assert!(again.is_err(), "已在合集里的画集应被拒绝");

    // 拆散后成员回到网格
    crate::series::dissolve_series(&context.conn, series_id).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(page.total, 3);
    assert!(page.series.as_ref().map_or(true, |list| list.is_empty()));
}

/// 每个文件单独的标签要落在自己头上，没单独填的回落到全局那份。
#[test]
fn path_tags_apply_per_file() {
    let fixture = Fixture::new();
    let a = fixture.source.join("甲本.cbz");
    let b = fixture.source.join("乙本.cbz");
    write_zip(&a, &["001.png"], 7);
    write_zip(&b, &["001.png", "002.png"], 17);
    let options = ImportOptions {
        tags: vec![TagDraft {
            name: "全局标签".into(),
            category: None,
        }],
        path_tags: vec![
            crate::models::PathTags {
                path: a.to_string_lossy().to_string(),
                tags: vec![TagDraft {
                    name: "甲的专属".into(),
                    category: None,
                }],
            },
            crate::models::PathTags {
                path: b.to_string_lossy().to_string(),
                tags: vec![TagDraft {
                    name: "乙的专属".into(),
                    category: None,
                }],
            },
        ],
        ..Default::default()
    };
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![a, b],
        options,
        |_| {},
    );

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(page.total, 2);
    let names_of = |file_name: &str| {
        let card = page
            .items
            .iter()
            .find(|card| card.file_name == file_name)
            .unwrap();
        db::archive_tags(&context.conn, card.id)
            .unwrap()
            .into_iter()
            .map(|tag| tag.name)
            .collect::<Vec<_>>()
    };
    let a_tags = names_of("甲本.cbz");
    let b_tags = names_of("乙本.cbz");
    assert!(a_tags.contains(&"甲的专属".to_string()), "甲: {a_tags:?}");
    assert!(b_tags.contains(&"乙的专属".to_string()), "乙: {b_tags:?}");
    assert!(
        !a_tags.contains(&"乙的专属".to_string()),
        "甲不该拿到乙的标签"
    );
}

/// 权重为 0 的标签必须把整本画集排除出候选，而不是只把它的权重算 0。#[test]
fn zero_weight_tag_excludes_archive_entirely() {
    let fixture = Fixture::new();

    let keep = fixture.source.join("保留的本.cbz");
    let drop = fixture.source.join("排除的本.cbz");
    write_zip(&keep, &["a.png"], 11);
    write_zip(&drop, &["b.png"], 22);

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![keep, drop],
        ImportOptions {
            tags: vec![TagDraft {
                name: "共同标签".into(),
                category: None,
            }],
            ..Default::default()
        },
        |_| {},
    );
    assert_eq!(report.imported, 2, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let drop_id = page
        .items
        .iter()
        .find(|item| item.title == "排除的本")
        .unwrap()
        .id;

    db::add_tag(&context.conn, drop_id, "不想看的标签").unwrap();
    let tags = db::list_tags(&context.conn).unwrap();
    let zero_tag = tags.iter().find(|t| t.name == "不想看的标签").unwrap();
    assert_eq!(zero_tag.weight, db::DEFAULT_TAG_WEIGHT, "新标签默认 100 权");
    db::set_tag_weight(&context.conn, zero_tag.id, 0).unwrap();

    let fill = crate::queue::fill_queue(
        &mut context.conn,
        "测试目录",
        &crate::models::QueueFillOptions {
            size: Some(10),
            tag_ids: vec![],
            include_read: None,
        },
        Some(1),
    )
    .unwrap();

    assert_eq!(fill.added, 1, "应只挑到 1 本：{:?}", fill.titles);
    assert_eq!(fill.titles, vec!["保留的本".to_string()]);
    assert_eq!(fill.excluded_by_weight, 1, "被 0 权标签排除 1 本");
}

/// 看得少的更容易被挑中：连跑多个种子，新本应显著多于已看过很多遍的。
#[test]
fn queue_prefers_less_read_archives() {
    let fixture = Fixture::new();

    let fresh = fixture.source.join("新本.cbz");
    let seen = fixture.source.join("看过的本.cbz");
    write_zip(&fresh, &["a.png"], 31);
    write_zip(&seen, &["b.png"], 44);

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![fresh, seen],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 2, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let seen_id = page
        .items
        .iter()
        .find(|item| item.title == "看过的本")
        .unwrap()
        .id;

    for _ in 0..9 {
        db::record_read(&context.conn, seen_id).unwrap();
    }
    let reread = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let counter = reread
        .items
        .iter()
        .find(|item| item.title == "看过的本")
        .unwrap();
    assert_eq!(counter.read_count, 9, "阅读次数应累计");

    let mut fresh_hits = 0;
    let mut seen_hits = 0;
    for seed in 0..120u64 {
        // 每次换目录名，避免「已在本目录里」把候选清空
        let name = format!("抽样-{seed}");
        let fill = crate::queue::fill_queue(
            &mut context.conn,
            &name,
            &crate::models::QueueFillOptions {
                size: Some(1),
                tag_ids: vec![],
                include_read: Some(true),
            },
            Some(seed),
        )
        .unwrap();
        match fill.titles.first().map(String::as_str) {
            Some("新本") => fresh_hits += 1,
            Some("看过的本") => seen_hits += 1,
            other => panic!("意外结果：{other:?}"),
        }
    }
    assert!(
        fresh_hits > seen_hits,
        "新本应更容易被挑中：fresh={fresh_hits} seen={seen_hits}"
    );
}

/// 待看目录数量不设上限（管理员要求「可造任意队列」），新建不再淘汰旧的。
#[test]
fn queues_have_no_cap() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("A.cbz");
    write_zip(&zip, &["a.png"], 5);

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 1, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    for index in 0..5 {
        crate::queue::fill_queue(
            &mut context.conn,
            &format!("目录-{index}"),
            &crate::models::QueueFillOptions {
                size: Some(1),
                tag_ids: vec![],
                include_read: Some(true),
            },
            Some(index),
        )
        .unwrap();
    }

    let queues = crate::queue::list_queues(&context.conn).unwrap();
    assert_eq!(queues.len(), 5, "5 个目录全部保留：{queues:?}");
    assert_eq!(queues[0].name, "目录-4", "最新建的在最前");
}

/// 批量入队：按传入顺序落位、任意数量、重复加入跳过（管理员要求：自选任意数量）。
#[test]
fn add_many_to_queue_keeps_order_and_skips_duplicates() {
    let fixture = Fixture::new();
    let mut zips = Vec::new();
    for index in 0..4 {
        let path = fixture.source.join(format!("包-{index}.cbz"));
        write_zip(&path, &["a.png"], 40 + index as u8);
        zips.push(path);
    }
    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        zips,
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 4, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let id_of = |title: &str| {
        page.items
            .iter()
            .find(|item| item.title == title)
            .unwrap()
            .id
    };
    let ids = vec![
        id_of("包-3"),
        id_of("包-0"),
        id_of("包-2"),
        id_of("包-1"),
    ];

    let queue = crate::queue::create_queue(&mut context.conn, "自选队列").unwrap();
    let added = crate::queue::add_many_to_queue(&mut context.conn, queue.id, &ids).unwrap();
    assert_eq!(added, 4, "4 本全部入队");
    let members = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members, ids, "队列成员按传入顺序排列");

    // 重复加入：全部跳过（保持原位置），不计新增。
    let again = crate::queue::add_many_to_queue(&mut context.conn, queue.id, &ids).unwrap();
    assert_eq!(again, 0, "重复加入不算新增");
    let members_again = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members_again, ids, "顺序不变");
}

/// 队列内上下移动：交换相邻成员的顺序，头/尾越界是幂等 no-op。
#[test]
fn move_queue_archive_swaps_neighbors() {
    let fixture = Fixture::new();
    let mut zips = Vec::new();
    for index in 0..3 {
        let path = fixture.source.join(format!("本-{index}.cbz"));
        write_zip(&path, &["a.png"], 50 + index as u8);
        zips.push(path);
    }
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        zips,
        ImportOptions::default(),
        |_| {},
    );

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let id_of = |title: &str| {
        page.items
            .iter()
            .find(|item| item.title == title)
            .unwrap()
            .id
    };
    let ids = vec![id_of("本-0"), id_of("本-1"), id_of("本-2")];
    let queue = crate::queue::create_queue(&mut context.conn, "顺序队列").unwrap();
    crate::queue::add_many_to_queue(&mut context.conn, queue.id, &ids).unwrap();

    // 把队尾那本上移一格 → [本-0, 本-2, 本-1]
    crate::queue::move_queue_archive(&mut context.conn, queue.id, ids[2], -1).unwrap();
    let members = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members, vec![ids[0], ids[2], ids[1]]);

    // 队头再上移：幂等，顺序不变
    crate::queue::move_queue_archive(&mut context.conn, queue.id, ids[0], -1).unwrap();
    let members = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members, vec![ids[0], ids[2], ids[1]]);

    // ids[2] 下移一次 → 回到 [0,1,2]；再下移一次在队尾，幂等
    crate::queue::move_queue_archive(&mut context.conn, queue.id, ids[2], 1).unwrap();
    let members = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members, vec![ids[0], ids[1], ids[2]]);
    crate::queue::move_queue_archive(&mut context.conn, queue.id, ids[2], 1).unwrap();
    let members = crate::queue::queue_archives(&context.conn, queue.id).unwrap();
    assert_eq!(members, vec![ids[0], ids[1], ids[2]]);
}

/// 待看目录进度：读完的本计入 finished。
#[test]
fn queue_progress_counts_finished() {
    let fixture = Fixture::new();
    let a = fixture.source.join("A.cbz");
    let b = fixture.source.join("B.cbz");
    write_zip(&a, &["1.png", "2.png"], 61);
    write_zip(&b, &["1.png"], 62);

    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![a, b],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 2, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    crate::queue::fill_queue(
        &mut context.conn,
        "进度测试",
        &crate::models::QueueFillOptions {
            size: Some(10),
            tag_ids: vec![],
            include_read: Some(true),
        },
        Some(9),
    )
    .unwrap();

    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let a_id = page
        .items
        .iter()
        .find(|item| item.title == "A")
        .unwrap()
        .id;
    // A 有两页，标到第 2 页 = 读完
    db::set_reading_progress(&context.conn, a_id, 2).unwrap();

    let queues = crate::queue::list_queues(&context.conn).unwrap();
    assert_eq!(queues[0].count, 2);
    assert_eq!(queues[0].finished, 1, "A 读完应计 1 本");
}

/// 回收站里的画集不再累计阅读次数。
#[test]
fn record_read_rejects_deleted_archive() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("A.cbz");
    write_zip(&zip, &["a.png"], 71);
    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 1, "errors: {:?}", report.errors);

    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let id = page.items[0].id;

    db::record_read(&context.conn, id).unwrap();
    db::delete_archive(&context.conn, id).unwrap();
    assert!(
        db::record_read(&context.conn, id).is_err(),
        "已进回收站的画集不应再计数"
    );
}

#[test]
fn daily_backup_skips_fresh_and_prunes_old() {
    let fixture = Fixture::new();
    let backups = fixture.library.join(".gallery").join("backups");

    // Fixture::new 里的 open_library 已经写了一份日备；确认它存在。
    let fresh: Vec<_> = fs::read_dir(&backups)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("library-daily-"))
        })
        .collect();
    assert_eq!(fresh.len(), 1, "首次打开应写一份日备");

    // 20 小时内再次打开：跳过，不新增。
    let context = db::open_library(&fixture.library).unwrap();
    drop(context);
    let after_skip = fs::read_dir(&backups).unwrap().count();
    assert_eq!(after_skip, 1, "20 小时内重复打开不应新增日备");

    // 伪造 7 份过期日备（时间戳远小于当前，排序在最前）。
    for index in 0..7i64 {
        let stamp: i64 = 1_000_000_000_000 + index; // 2001 年，肯定过期
        fs::write(backups.join(format!("library-daily-{stamp}.db")), b"stale").unwrap();
    }
    let context = db::open_library(&fixture.library).unwrap();
    drop(context);

    let mut names: Vec<String> = fs::read_dir(&backups)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with("library-daily-"))
        .collect();
    names.sort();
    assert_eq!(names.len(), 7, "日备应滚动保留最近 7 份（M2：管理员 11-28 拍板 3→7）");
    assert!(
        !names.iter().any(|name| name.contains("1000000000000")),
        "最老的过期日备应被清理"
    );
}

#[test]
fn search_matches_tag_translated_names() {
    let fixture = Fixture::new();

    for (name, salt) in [("城市 夜景.cbz", 5u8), ("海边 日落.cbz", 45)] {
        write_zip(&fixture.source.join(name), &["001.png"], salt);
    }
    let inputs = archive_files(&fixture.source);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        inputs,
        ImportOptions::default(),
        |_| {},
    );

    let mut context = db::open_library(&fixture.library).unwrap();
    let all = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    assert_eq!(all.total, 2);
    let city = all
        .items
        .iter()
        .find(|item| item.title.contains("城市"))
        .map(|item| item.id)
        .unwrap();
    let sea = all
        .items
        .iter()
        .find(|item| item.title.contains("海边"))
        .map(|item| item.id)
        .unwrap();

    let landscape = db::add_tag(&context.conn, city, "Landscape").unwrap();
    let sunset = db::add_tag(&context.conn, sea, "Sunset").unwrap();
    db::set_tag_translation(&context.conn, landscape.id, Some("风景摄影"), "ai").unwrap();
    db::set_tag_translation(&context.conn, sunset.id, Some("日落"), "ai").unwrap();

    let search = |keyword: &str| {
        library::query_archives(
            &context.conn,
            &fixture.library,
            &fixture.covers,
            &ArchiveQuery {
                search: Some(keyword.to_string()),
                ..ArchiveQuery::default()
            },
        )
        .unwrap()
        .total
    };

    // ≥3 字走 FTS：原文名与中文译名都要命中（英文 9 字符、中文 4 字）。
    assert_eq!(search("Landscape"), 1, "FTS 应命中标签原文名");
    assert_eq!(search("风景摄影"), 1, "FTS 应命中中文译名");
    assert_eq!(search("Sunset"), 1);
    // 2 字走 LIKE 兜底：trigram 打不中的短中文译名也要命中。
    assert_eq!(search("日落"), 1, "2 字译名应由 LIKE 兜底命中");
    assert_eq!(search("风景"), 1, "2 字译名前缀也应命中");

    // 摘掉标签后不再命中，且重挂后恢复（触发器双向维护）。
    db::remove_tag(&context.conn, city, landscape.id).unwrap();
    assert_eq!(search("风景摄影"), 0, "摘除标签后 tag_text 应清空");
    assert_eq!(search("日落"), 1, "另一本不受影响");
    db::add_tag(&context.conn, city, "Landscape").unwrap();
    assert_eq!(search("风景摄影"), 1, "重挂标签后译名搜索应恢复");
}

#[test]
fn queue_manual_add_and_remove() {
    use crate::fsutil;
    use crate::queue;

    let fixture = Fixture::new();
    write_zip(&fixture.source.join("A.cbz"), &["a.png"], 7u8);
    let inputs = archive_files(&fixture.source);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        inputs,
        ImportOptions::default(),
        |_| {},
    );

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    context
        .conn
        .execute(
            "INSERT INTO queues(name, created_at) VALUES ('手动目录', ?1)",
            [fsutil::now_ms()],
        )
        .unwrap();
    let queue_id = context.conn.last_insert_rowid();

    // 正常加入 → 重复加入幂等返回 false
    assert!(queue::add_to_queue(&context.conn, queue_id, archive_id).unwrap());
    assert!(!queue::add_to_queue(&context.conn, queue_id, archive_id).unwrap());
    assert_eq!(
        queue::queue_archives(&context.conn, queue_id).unwrap(),
        vec![archive_id]
    );

    // 目录不存在 / 画集不存在（用不存在的 id 冒充）都要报错
    assert!(queue::add_to_queue(&context.conn, 9999, archive_id).is_err());
    assert!(queue::add_to_queue(&context.conn, queue_id, 424242).is_err());

    // 回收站里的画集不能加入
    db::delete_archive(&context.conn, archive_id).unwrap();
    assert!(queue::add_to_queue(&context.conn, queue_id, archive_id).is_err());

    // 恢复后可以移出；重复移出幂等
    db::restore_archive(&context.conn, archive_id).unwrap();
    queue::remove_from_queue(&context.conn, queue_id, archive_id).unwrap();
    assert!(queue::queue_archives(&context.conn, queue_id).unwrap().is_empty());
    queue::remove_from_queue(&context.conn, queue_id, archive_id).unwrap();
}

#[test]
fn dot_prefixed_page_files_are_not_ignored() {
    use crate::archive::{is_ignored_entry, is_image_name};

    // 「.Amiya._0.webp」这类以点开头的正常动画页必须保留（2026-11-20 实测包全被误杀）
    assert!(!is_ignored_entry(".Amiya._0.webp"));
    assert!(is_image_name(".Amiya._0.webp"));
    assert!(!is_ignored_entry("pages/.Hello._1of39.webp"));

    // 点目录整棵跳过、AppleDouble 资源叉跳过、原有垃圾规则不变
    assert!(is_ignored_entry(".git/config"));
    assert!(is_ignored_entry(".hidden/pic.jpg"));
    assert!(is_ignored_entry("._cover.jpg"));
    assert!(is_ignored_entry("__MACOSX/._a.jpg"));
    assert!(is_ignored_entry("sub/.DS_Store"));
    assert!(is_ignored_entry("sub/thumbs.db"));
    // 文件名层面不再按点前缀误杀；垃圾最终由扩展名白名单兜底
    // （.DS_Store.md 不是 ignored，但 is_image_name("md")=false，进不了页清单）
    assert!(!is_ignored_entry(".DS_Store.md"));
    assert!(!is_image_name(".DS_Store.md"));
}

#[test]
fn sevenz_container_lists_and_reads_entries() {
    use std::io::Cursor;

    use sevenz_rust2::{ArchiveEntry, ArchiveWriter};

    let fixture = Fixture::new();
    let path = fixture.source.join("Container.7z");
    {
        let mut writer = ArchiveWriter::create(&path).unwrap();
        writer
            .push_archive_entry(ArchiveEntry::new_file("b.png"), Some(Cursor::new(vec![1u8, 2, 3])))
            .unwrap();
        writer
            .push_archive_entry(ArchiveEntry::new_file(".A._0.webp"), Some(Cursor::new(vec![9u8; 2048])))
            .unwrap();
        writer
            .push_archive_entry(ArchiveEntry::new_directory("sub"), None::<std::io::Empty>)
            .unwrap();
        writer
            .push_archive_entry(ArchiveEntry::new_file("sub/a.jpg"), Some(Cursor::new(vec![7u8; 512])))
            .unwrap();
        writer.finish().unwrap();
    }

    let entries = crate::container::list_entries(&path).unwrap();
    // 目录不占文件序号
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].name, "b.png");
    assert_eq!(entries[1].name, ".A._0.webp");
    assert_eq!(entries[2].name, "sub/a.jpg");

    // 首读触发解包缓存，二读走缓存，字节必须一致
    let bytes = crate::container::read_entry(&path, 1).unwrap();
    assert_eq!(bytes, vec![9u8; 2048]);
    let bytes = crate::container::read_entry(&path, 0).unwrap();
    assert_eq!(bytes, vec![1u8, 2, 3]);
    let bytes = crate::container::read_entry(&path, 2).unwrap();
    assert_eq!(bytes, vec![7u8; 512]);
    assert!(crate::container::read_entry(&path, 3).is_err());

    // 与白名单/忽略规则协同：点前缀动画页也在内
    assert_eq!(crate::archive::count_pages(&path).unwrap(), 3);
}

#[test]
fn gif_anim_meta_reads_frame_count_and_duration() {
    use image::codecs::gif::GifEncoder;
    use image::{Delay, Frame, RgbaImage};
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    let fixture = Fixture::new();
    let path = fixture.source.join("anim-in-zip.zip");

    // 造一个两帧、100ms+200ms 的真 GIF，装进 zip 模拟真实页路径
    let mut gif_bytes: Vec<u8> = Vec::new();
    {
        let mut img1 = RgbaImage::new(4, 4);
        img1.put_pixel(0, 0, image::Rgba([255, 0, 0, 255]));
        let mut img2 = RgbaImage::new(4, 4);
        img2.put_pixel(1, 1, image::Rgba([0, 255, 0, 255]));
        let mut encoder = GifEncoder::new(&mut gif_bytes);
        encoder
            .encode_frame(Frame::from_parts(img1, 0, 0, Delay::from_numer_denom_ms(100, 1)))
            .unwrap();
        encoder
            .encode_frame(Frame::from_parts(img2, 0, 0, Delay::from_numer_denom_ms(200, 1)))
            .unwrap();
        drop(encoder);
    }

    {
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = ZipWriter::new(file);
        zip.start_file("a.gif", SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, &gif_bytes).unwrap();
        zip.finish().unwrap();
    }

    // 元数据只扫块头：帧数 / 总时长 / 原始尺寸都要对
    let meta = crate::anim::anim_meta(&path, 0).unwrap();
    assert!(meta.animated);
    assert_eq!(meta.frames, 2);
    assert_eq!(meta.total_duration_ms, 300);
    assert_eq!((meta.width, meta.height), (4, 4));

    // 第二次走 meta 缓存，结果必须一致
    let cached = crate::anim::anim_meta(&path, 0).unwrap();
    assert_eq!(cached.frames, 2);
    assert_eq!(cached.total_duration_ms, 300);

    // 静态页：meta 必须报 animated=false
    let static_zip = fixture.source.join("static-in-zip.zip");
    {
        let file = std::fs::File::create(&static_zip).unwrap();
        let mut zip = ZipWriter::new(file);
        zip.start_file("b.png", SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, &png_bytes([10, 20, 30])).unwrap();
        zip.finish().unwrap();
    }
    let static_meta = crate::anim::anim_meta(&static_zip, 0).unwrap();
    assert!(!static_meta.animated);
    assert_eq!(static_meta.frames, 0);
}

#[test]
#[ignore]
fn real_pack_anim_meta_diagnostics() {
    // 需要真实包的诊断：路径从环境变量取，公开仓库里不带个人库路径。
    let real_zip = std::env::var("HUAXIA_DIAG_ZIP").unwrap_or_default();
    let path = std::path::Path::new(&real_zip);
    if real_zip.is_empty() || !path.exists() {
        eprintln!("[diag] 真实包不存在，跳过");
        return;
    }

    // 只测「进页要多快」：meta 必须只扫块头，不整段解码。
    for index in 0..2 {
        let started = std::time::Instant::now();
        match crate::anim::anim_meta(path, index) {
            Ok(meta) => eprintln!("[diag] page{index} meta={meta:?} (耗时 {:?})", started.elapsed()),
            Err(error) => eprintln!("[diag] page{index} ERROR: {error}"),
        }
    }

    let ttako_raw = std::env::var("HUAXIA_DIAG_ZIP2").unwrap_or_default();
    let ttako = std::path::Path::new(&ttako_raw);
    if !ttako_raw.is_empty() && ttako.exists() {
        let started = std::time::Instant::now();
        match crate::anim::anim_meta(ttako, 0) {
            Ok(meta) => eprintln!(
                "[diag] ttako page0 meta={meta:?} (耗时 {:?})",
                started.elapsed()
            ),
            Err(error) => eprintln!("[diag] ttako page0 ERROR: {error}"),
        }
    }
}

/// 真实动图包的「取一页要多久」诊断：区分压缩方式 / 解压耗时 / 缓存命中耗时。
///
/// 用途：动图阅读「加载速度堪忧」时先看清瓶颈在「解压」「传输」还是「渲染」。
/// 跑法：`cargo test --lib real_pack_page_read_diagnostics -- --ignored --nocapture`
#[test]
#[ignore]
fn real_pack_page_read_diagnostics() {
    use std::time::Instant;

    // 需要真实包的诊断：路径从环境变量取，公开仓库里不带个人库路径。
    let packs = [
        std::env::var("HUAXIA_DIAG_ZIP").unwrap_or_default(),
        std::env::var("HUAXIA_DIAG_ZIP2").unwrap_or_default(),
    ]
    .into_iter()
    .filter(|pack| !pack.is_empty())
    .collect::<Vec<String>>();

    for pack in packs {
        let path = std::path::Path::new(&pack);
        if !path.exists() {
            eprintln!("[diag] 真实包不存在，跳过: {pack}");
            continue;
        }

        let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        eprintln!(
            "\n[diag] ===== {pack}\n[diag] 包体 {:.1} MB",
            size as f64 / 1048576.0
        );

        // 每个条目的压缩方式与压缩前后大小：判断「解压」到底贵不贵。
        if let Ok(file) = std::fs::File::open(path)
            && let Ok(mut zip) = zip::ZipArchive::new(file)
        {
            let (mut compressed, mut unpacked) = (0u64, 0u64);
            let count = zip.len();
            for index in 0..count {
                let Ok(entry) = zip.by_index(index) else {
                    continue;
                };
                compressed += entry.compressed_size();
                unpacked += entry.size();
                if index < 2 || entry.size() > 4 * 1024 * 1024 {
                    eprintln!(
                        "[diag]  entry {index:>4} method={:?} comp={:.1}MB raw={:.1}MB  {}",
                        entry.compression(),
                        entry.compressed_size() as f64 / 1048576.0,
                        entry.size() as f64 / 1048576.0,
                        entry.name()
                    );
                }
            }
            eprintln!(
                "[diag] 共 {count} 条目；压缩合计 {:.1} MB / 原始合计 {:.1} MB",
                compressed as f64 / 1048576.0,
                unpacked as f64 / 1048576.0
            );
        }

        for index in 0..3 {
            let started = Instant::now();
            match crate::reader::read_page(path, index, false) {
                Ok(page) => eprintln!(
                    "[diag] read_page({index}) 冷 {:.2} MB \"{}\" 耗时 {:?}",
                    page.bytes as f64 / 1048576.0,
                    page.name,
                    started.elapsed()
                ),
                Err(error) => eprintln!("[diag] read_page({index}) ERROR: {error}"),
            }

            let started = Instant::now();
            let _ = crate::reader::read_page(path, index, false);
            eprintln!("[diag] read_page({index}) 热(后端缓存) 耗时 {:?}", started.elapsed());
        }

        // 协议层每次请求都要把整页字节 clone 一份（UI 线程上）。
        if let Ok(page) = crate::reader::read_page(path, 0, false) {
            if let Some(hit) = crate::reader::cached_page(path, 0) {
                let started = Instant::now();
                let body = hit.bytes.as_ref().clone();
                eprintln!(
                    "[diag] 协议层 clone {} 字节 耗时 {:?}",
                    body.len(),
                    started.elapsed()
                );
            }
            let _ = page;
        }
    }
}

#[test]
#[ignore]
fn generate_progress_hud_preview() {
    let dir = std::env::temp_dir().join("huaxia-hud-preview");
    let _ = std::fs::create_dir_all(&dir);
    let hud = dir.join("release-progress.ps1");
    let source = crate::release::progress_hud_source(
        &dir.join("progress.json").to_string_lossy().to_string(),
        &dir.join("archive-gallery.exe").to_string_lossy().to_string(),
    );
    let mut bytes: Vec<u8> = vec![0xEF, 0xBB, 0xBF];
    bytes.extend(source.as_bytes());
    std::fs::write(&hud, bytes).unwrap();
    eprintln!("[hud] generated: {}", hud.display());
}

#[test]
fn progress_hud_source_drag_minimize_weighted_eta() {
    let source = crate::release::progress_hud_source(
        r"C:\r\progress.json",
        r"C:\app\archive-gallery.exe",
    );
    // 占位符必须全部替换，路径按 PS 单引号字面量落进去
    assert!(!source.contains("__PROGRESS_PATH__"));
    assert!(!source.contains("__EXE_PATH__"));
    assert!(source.contains(r"'C:\r\progress.json'"));
    assert!(source.contains(r"'C:\app\archive-gallery.exe'"));
    // 可拖动：模拟标题栏三件套（ReleaseCapture + WM_NCLBUTTONDOWN）
    assert!(source.contains("ReleaseCapture"));
    assert!(source.contains("0xA1"));
    // 可最小化成小条再还原
    assert!(source.contains("Set-Collapsed"));
    assert!(source.contains("restoreButton"));
    assert!(source.contains("AutoEllipsis"));
    // 加权进度：预计时长字段 + 预计剩余 + 超时标注
    assert!(source.contains("stageExpectedSec"));
    assert!(source.contains("totalExpectedSec"));
    assert!(source.contains("预计剩约"));
    assert!(source.contains("本步比平时慢"));
    // 高缩放屏不发虚：启动即声明 DPI aware
    assert!(source.contains("SetProcessDPIAware"));
    // PS5.1 兼容：不用空值合并 ??（5.1 不支持，写坏直接语法错）
    assert!(!source.contains("??"));
}

#[test]
fn progress_hud_source_raw_string_is_safe() {
    // 模板正文一旦出现 "## 会截断 Rust 原始字符串——编译期发现不了，跑一下才算数
    let source = crate::release::progress_hud_source("p", "e");
    assert!(source.starts_with("# 由画匣生成"));
    assert!(source.contains("$form.ShowDialog()"));
}

/// v10 散图收藏夹：迁移建表 + 全链路（建区/扫描/评分收藏/画廊收集/提取另存）。
#[test]
fn loose_collection_roundtrip_scan_collect_extract() {
    let fixture = Fixture::new();
    let zip = fixture.source.join("A.cbz");
    write_zip(&zip, &["a.png", "b.png"], 30);
    let report = importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        vec![zip],
        ImportOptions::default(),
        |_| {},
    );
    assert_eq!(report.imported, 1, "errors: {:?}", report.errors);

    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    // 建区（默认根 = 库根旁「散图」）+ 手动放两张图 + 扫描
    let loose_root = fixture.library.parent().unwrap().join("散图");
    let loose_dir = loose_root.join("测试区");
    std::fs::create_dir_all(&loose_dir).unwrap();
    std::fs::write(loose_dir.join("手动.png"), png_bytes([10, 20, 30])).unwrap();
    std::fs::write(loose_dir.join("手动2.jpg"), png_bytes([40, 50, 60])).unwrap();

    let collection = crate::loose_images::create_collection(
        &mut context.conn,
        "测试区",
        None,
        &loose_root,
    )
    .unwrap();
    assert_eq!(collection.count, 0);

    let (added, missing, total) =
        crate::loose_images::scan_collection(&mut context.conn, collection.id).unwrap();
    assert_eq!((added, missing, total), (2, 0, 2), "两张图都应登记");

    // 评分与收藏
    let images = crate::loose_images::list_images(&context.conn, collection.id).unwrap();
    let manual = images
        .iter()
        .find(|image| image.path.as_deref().unwrap_or("").ends_with("手动.png"))
        .unwrap();
    crate::loose_images::set_rating(&context.conn, manual.id, 88).unwrap();
    crate::loose_images::set_favorite(&context.conn, manual.id, true).unwrap();
    let images = crate::loose_images::list_images(&context.conn, collection.id).unwrap();
    let manual = images
        .iter()
        .find(|image| image.id == manual.id)
        .unwrap();
    assert_eq!(manual.rating, 88);
    assert!(manual.favorite);

    // 画廊收集（指向源页）+ 幂等
    let collected =
        crate::loose_images::collect_archive_page(&context.conn, collection.id, archive_id, 0)
            .unwrap();
    assert_eq!(collected.kind, "archive_page");
    assert_eq!(collected.page_index, Some(0));
    let again = crate::loose_images::collect_archive_page(
        &context.conn,
        collection.id,
        archive_id,
        0,
    )
    .unwrap();
    assert_eq!(again.id, collected.id, "重复收集应幂等");

    // 提取另存：文件落进区文件夹并登记为 file 型
    let extracted = crate::loose_images::extract_page(
        &mut context.conn,
        &fixture.library,
        collection.id,
        archive_id,
        1,
    )
    .unwrap();
    assert_eq!(extracted.kind, "file");
    assert!(
        extracted
            .path
            .as_deref()
            .unwrap_or("")
            .contains("散图"),
        "提取文件应落在区文件夹里：{:?}",
        extracted.path
    );
    assert!(Path::new(extracted.path.as_deref().unwrap_or("")).exists());

    // 文件被外部删除 → 扫描标缺失；恢复 → 复活
    std::fs::remove_file(loose_dir.join("手动2.jpg")).unwrap();
    let (_, missing, _) =
        crate::loose_images::scan_collection(&mut context.conn, collection.id).unwrap();
    assert_eq!(missing, 1, "外部删除应标缺失");
    std::fs::write(loose_dir.join("手动2.jpg"), png_bytes([9, 9, 9])).unwrap();
    let (_, missing, _) =
        crate::loose_images::scan_collection(&mut context.conn, collection.id).unwrap();
    assert_eq!(missing, 0, "文件恢复应复活");

    let restored = crate::loose_images::list_images(&context.conn, collection.id).unwrap();
    assert!(restored.iter().all(|r| !r.missing));
    let id = restored.iter().find(|r| r.favorite).unwrap().id;
    let change = crate::loose_images::change_trash;
    assert!(change(&context.conn, id, "purge").is_err());
    change(&context.conn, id, "trash").unwrap();
    assert!(crate::loose_images::delete_collection(&mut context.conn, collection.id).is_err());
    assert_eq!(crate::loose_images::scan_collection(&mut context.conn, collection.id).unwrap().0, 0);
    assert!(crate::loose_images::list_images(&context.conn, collection.id).unwrap().iter().all(|r| r.id != id));
    change(&context.conn, id, "restore").unwrap();
    assert!(crate::loose_images::list_images(&context.conn, collection.id).unwrap().iter().any(|r| r.id == id && r.rating == 88 && r.favorite));
    change(&context.conn, id, "trash").unwrap();
    change(&context.conn, id, "purge").unwrap();
    assert!(loose_dir.join("手动.png").exists());

    // 删除区：记录清空，磁盘文件原样保留
    let files_before: Vec<_> = std::fs::read_dir(&loose_dir)
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    crate::loose_images::delete_collection(&mut context.conn, collection.id).unwrap();
    let files_after: Vec<_> = std::fs::read_dir(&loose_dir)
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    assert_eq!(files_before.len(), files_after.len(), "删区不动文件");
}

/// v14 收口（管理员 2026-11-30）：合并链必须不断。
///
/// 场景：A「巨乳」先并进 B「big breasts」，B 又并进 C「huge breasts」。
/// 期望：C 上同时留着 A 的名字、A 的中文译名、B 的名字；三步都还能搜回同一批画集，
/// 而不是 B 一被删就把挂在 B 身上的 A 一起带走（tag_aliases 是 ON DELETE CASCADE）。
#[test]
fn merge_chain_keeps_every_name_reachable() {
    let fixture = Fixture::new();
    write_zip(&fixture.source.join("链式合并.cbz"), &["001.png"], 12);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );
    let mut context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    // 三个名字都选不会被词典归一的：否则 add_tag 会把「巨乳」直接并成
    // big breasts，A 和 B 拿到同一个 id，这条链根本搭不起来。
    let a = db::add_tag(&context.conn, archive_id, "甲组近义词").unwrap();
    let b = db::add_tag(&context.conn, archive_id, "乙组主名").unwrap();
    let c = db::add_tag(&context.conn, archive_id, "丙组总名").unwrap();
    assert_ne!(a.id, b.id);
    assert_ne!(b.id, c.id);

    // A 自己再带一个二级别名，模拟「中文译名 + 另一种写法」的真实库状态。
    db::add_tag_alias(&context.conn, a.id, "甲的另一种写法", None).unwrap();

    let merged = db::merge_tags(&mut context.conn, &[a.id], b.id).unwrap();
    assert!(merged.aliases.iter().any(|alias| alias == "甲的另一种写法"));

    let merged = db::merge_tags(&mut context.conn, &[b.id], c.id).unwrap();
    for name in ["乙组主名", "甲组近义词", "甲的另一种写法"] {
        assert!(
            merged.aliases.iter().any(|alias| alias.eq_ignore_ascii_case(name)),
            "二级合并后别名 {name} 应仍在目标上，实际：{:?}",
            merged.aliases
        );
        assert_eq!(
            db::resolve_alias(&context.conn, name).unwrap(),
            Some(c.id),
            "别名 {name} 应仍能解析到最终主标签"
        );
    }

    let remaining = db::list_tags(&context.conn).unwrap();
    assert!(
        remaining.iter().all(|tag| tag.id != a.id && tag.id != b.id),
        "两个来源标签行都应已物理删除"
    );
    assert!(remaining.iter().any(|tag| tag.id == c.id));
}

/// v14 收口：批量贴标签时，别名写进来要挂回主标签，不能再造一条同义标签。
#[test]
fn bulk_link_resolves_alias_instead_of_creating_twin() {
    let fixture = Fixture::new();
    write_zip(&fixture.source.join("别名批量.cbz"), &["001.png"], 21);
    importer::import_with_progress(
        &fixture.library,
        &fixture.covers,
        archive_files(&fixture.source),
        ImportOptions::default(),
        |_| {},
    );
    let context = db::open_library(&fixture.library).unwrap();
    let page = library::query_archives(
        &context.conn,
        &fixture.library,
        &fixture.covers,
        &ArchiveQuery::default(),
    )
    .unwrap();
    let archive_id = page.items[0].id;

    // 用不会被词典归一的词：走 canonical_tag_name 的别名不会被改写，
    // 才能确认它进的是「认别名」分支，而不是「名字撞上现有标签」那条。
    let main = db::add_tag(&context.conn, archive_id, "丁组主名").unwrap();
    db::add_tag_alias(&context.conn, main.id, "丁组的别名写法", None).unwrap();
    let before = db::list_tags(&context.conn).unwrap().len();

    let report = db::link_tags_in_tx(
        &context.conn,
        archive_id,
        &[TagDraft {
            name: "丁组的别名写法".to_string(),
            category: None,
        }],
    )
    .unwrap();
    assert_eq!(report.added, 0, "别名不应新建标签");
    assert_eq!(report.existing, 1);

    let after = db::list_tags(&context.conn).unwrap();
    assert_eq!(after.len(), before, "标签总数不应变化");
    let attached = db::archive_tags(&context.conn, archive_id).unwrap();
    assert!(
        attached.iter().any(|tag| tag.id == main.id),
        "别名应把画集挂到主标签上"
    );
}


/*
  1.4.23：parse_page_count 的回归测试。

  这个函数被改错过两次，两次都是「没先跳过标签属性」：
  - 第一版把所有数字拼接 → class 名里的 2 + 页数 49 = 249；
  - 第二版只取第一段连续数字 → 取到 class 名里的 2，于是只抓第一页 20 张。

  所以这里把三种真实 HTML 形状都钉住，改这个函数前先跑它们。
*/
#[cfg(test)]
mod page_count_tests {
    use crate::netdl::parse_page_count_for_test;

    #[test]
    fn parses_standard_exhentai_length_row() {
        let html = r#"<table id="gdd"><tr><td class="gdt1">Length:</td><td class="gdt2">49 pages</td></tr></table>"#;
        assert_eq!(parse_page_count_for_test(html), 49);
    }

    #[test]
    fn parses_single_page_gallery() {
        let html = r#"<td class="gdt1">Length:</td><td class="gdt2">1 page</td>"#;
        assert_eq!(parse_page_count_for_test(html), 1);
    }

    #[test]
    fn parses_large_page_count_without_concatenating_class_digits() {
        // 三位数页数：class 名里的 2 绝不能混进来（否则会变成 2123 之类）。
        let html = r#"<td class="gdt1">Length:</td><td class="gdt2">1234 pages</td>"#;
        assert_eq!(parse_page_count_for_test(html), 1234);
    }

    #[test]
    fn returns_zero_when_length_row_missing() {
        let html = r#"<html><body>登录页，没有 gdd 表</body></html>"#;
        assert_eq!(parse_page_count_for_test(html), 0);
    }

    #[test]
    fn pages_needed_matches_thumb_pagination() {
        // 20 张一页：49 页要翻 3 次（0/1/2），不是 1 次。
        assert_eq!(crate::netdl::pages_needed_for_test(49), 3);
        assert_eq!(crate::netdl::pages_needed_for_test(20), 1);
        assert_eq!(crate::netdl::pages_needed_for_test(21), 2);
        assert_eq!(crate::netdl::pages_needed_for_test(0), 1);
    }
}
