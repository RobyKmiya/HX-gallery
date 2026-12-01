import sqlite3, os
p = r"F:\Hthings\Supervideo\.vault\vault.db"
con = sqlite3.connect("file:"+p.replace("\\","/")+"?mode=ro", uri=True)
cur = con.cursor()
cur.execute("SELECT id,name,kind,group_name FROM collections WHERE deleted_at=0 AND kind='auto' ORDER BY CAST(name AS INTEGER), name")
print("=== AUTO (file management) ===")
for r in cur.fetchall(): print(r)
print("=== folder_no vs path ===")
cur.execute("SELECT folder_no, path FROM videos WHERE trashed=0 LIMIT 5")
for r in cur.fetchall(): print(r)
print("=== distinct top dirs ===")
cur.execute("SELECT DISTINCT substr(path, 21, instr(substr(path,21), '\\')-1) d FROM videos WHERE trashed=0")
for r in cur.fetchall(): print(repr(r[0]))
