import sqlite3, os
p = r"F:\Hthings\Supervideo\.vault\vault.db"
con = sqlite3.connect("file:"+p.replace("\\","/")+"?mode=ro", uri=True)
cur = con.cursor()
cur.execute("SELECT id,name,kind,group_name,sort_order FROM collections WHERE deleted_at=0 ORDER BY sort_order, name")
for r in cur.fetchall():
    print(r)
print("--- folder_no distribution ---")
cur.execute("SELECT folder_no, COUNT(*) FROM videos WHERE trashed=0 GROUP BY folder_no ORDER BY folder_no LIMIT 30")
for r in cur.fetchall(): print(r)
