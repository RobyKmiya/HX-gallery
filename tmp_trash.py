import sqlite3
p = r"F:\Hthings\Supervideo\.vault\vault.db"
con = sqlite3.connect("file:"+p.replace("\\","/")+"?mode=ro", uri=True)
cur = con.cursor()
cur.execute("SELECT COUNT(*) FROM videos WHERE trashed=1")
print("trashed videos:", cur.fetchone()[0])
cur.execute("SELECT id,file_name,trashed,path FROM videos WHERE trashed=1 LIMIT 3")
for r in cur.fetchall(): print(r)
print("--- collections deleted ---")
cur.execute("SELECT COUNT(*) FROM collections WHERE deleted_at<>0")
print(cur.fetchone()[0])
