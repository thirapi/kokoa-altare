export const githubTools = [
  {
    functionDeclarations: [
      {
        name: "listGitHubIssues",
        description: "Mengambil daftar issue dari repositori GitHub tertentu.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            state: {
              type: "STRING",
              description: "Status issue: 'open', 'closed', atau 'all'.",
              enum: ["open", "closed", "all"],
            },
          },
          required: ["owner", "repo"],
        },
      },
      {
        name: "getPRDiff",
        description:
          "Mengambil diff (perubahan kode) mentah dari Pull Request di GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            pull_number: { type: "NUMBER", description: "Nomor Pull Request." },
          },
          required: ["owner", "repo", "pull_number"],
        },
      },
      {
        name: "getPRComments",
        description:
          "Mengambil daftar komentar diskusi, review verdict, dan komentar inline per baris pada Pull Request GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            pull_number: { type: "NUMBER", description: "Nomor Pull Request." },
          },
          required: ["owner", "repo", "pull_number"],
        },
      },
      {
        name: "createGitHubIssue",
        description: "Membuat issue baru di repositori GitHub tertentu.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            title: { type: "STRING", description: "Judul issue." },
            body: { type: "STRING", description: "Isi atau deskripsi issue." },
            labels: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Daftar label untuk issue.",
            },
          },
          required: ["owner", "repo", "title"],
        },
      },
      {
        name: "getFileContent",
        description: "Membaca isi file mentah dari repositori GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            path: {
              type: "STRING",
              description: "Path lengkap ke file dalam repo (contoh: src/index.js).",
            },
            ref: {
              type: "STRING",
              description: "Nama branch, commit SHA, atau tag. Default ke default branch.",
            },
          },
          required: ["owner", "repo", "path"],
        },
      },
      {
        name: "getRepoOverview",
        description: "Mengambil ringkasan repositori GitHub dalam 1 panggilan (metadata repo, isi folder root, README terpotong, dan manifest seperti package.json/go.mod/pyproject.toml). Lebih hemat giliran daripada memanggil beberapa tool terpisah.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            ref: {
              type: "STRING",
              description: "Nama branch/tag/SHA opsional.",
            },
          },
          required: ["owner", "repo"],
        },
      },
      {
        name: "delegateSubagents",
        description: "Menjalankan 1-4 sub-agent spesialis secara paralel dengan konteks terisolasi (read-only) untuk riset multi-topik, eksplorasi beberapa area repo sekaligus, atau review kode/PR sebelum disintesis.",
        parameters: {
          type: "OBJECT",
          properties: {
            tasks: {
              type: "ARRAY",
              description: "Daftar sub-tugas paralel (maksimal 4 worker).",
              items: {
                type: "OBJECT",
                properties: {
                  role: {
                    type: "STRING",
                    description: "Peran worker: 'researcher' (riset web), 'explorer' (eksplorasi repo GitHub), 'reviewer' (audit kode/PR), atau 'analyst' (gabungan).",
                    enum: ["researcher", "explorer", "reviewer", "analyst"],
                  },
                  goal: {
                    type: "STRING",
                    description: "Instruksi spesifik yang harus dikumpulkan/dianalisis oleh sub-agent ini.",
                  },
                  model_tier: {
                    type: "STRING",
                    description: "Opsional: 'fast' (model ringan/cepat) atau 'smart' (model reasoning 120B). Default sesuai role.",
                    enum: ["fast", "smart"],
                  },
                },
                required: ["role", "goal"],
              },
            },
          },
          required: ["tasks"],
        },
      },
      {
        name: "createOrUpdateFile",
        description: "Membuat baru atau memperbarui file yang sudah ada di repositori GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            path: {
              type: "STRING",
              description: "Path lengkap ke file tujuan dalam repo.",
            },
            message: {
              type: "STRING",
              description: "Pesan commit.",
            },
            content: {
              type: "STRING",
              description: "Isi file teks biasa.",
            },
            sha: {
              type: "STRING",
              description: "SHA dari file yang akan diupdate (diperlukan jika memperbarui file yang sudah ada).",
            },
            branch: {
              type: "STRING",
              description: "Nama branch tujuan commit. Default ke default branch.",
            },
          },
          required: ["owner", "repo", "path", "message", "content"],
        },
      },
      {
        name: "createPullRequest",
        description: "Membuat Pull Request baru di repositori GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            title: {
              type: "STRING",
              description: "Judul Pull Request.",
            },
            head: {
              type: "STRING",
              description: "Nama branch asal perubahan (contoh: feature-branch).",
            },
            base: {
              type: "STRING",
              description: "Nama branch tujuan merge (contoh: main atau master).",
            },
            body: {
              type: "STRING",
              description: "Deskripsi isi Pull Request.",
            },
          },
          required: ["owner", "repo", "title", "head", "base"],
        },
      },
      {
        name: "mergePullRequest",
        description: "Menggabungkan (merge) Pull Request di GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            pull_number: {
              type: "NUMBER",
              description: "Nomor Pull Request.",
            },
            commit_title: {
              type: "STRING",
              description: "Judul commit merge opsional.",
            },
            merge_method: {
              type: "STRING",
              description: "Metode merge: 'merge', 'squash', atau 'rebase'. Default ke 'merge'.",
              enum: ["merge", "squash", "rebase"],
            },
          },
          required: ["owner", "repo", "pull_number"],
        },
      },
      {
        name: "addLabels",
        description: "Menambahkan label ke issue atau Pull Request.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            issue_number: {
              type: "NUMBER",
              description: "Nomor issue atau Pull Request.",
            },
            labels: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "List nama label yang ingin ditambahkan.",
            },
          },
          required: ["owner", "repo", "issue_number", "labels"],
        },
      },
      {
        name: "assignUser",
        description: "Menetapkan assignee pada issue atau Pull Request.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            issue_number: {
              type: "NUMBER",
              description: "Nomor issue atau Pull Request.",
            },
            assignees: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "List username GitHub yang akan dijadikan assignee.",
            },
          },
          required: ["owner", "repo", "issue_number", "assignees"],
        },
      },
      {
        name: "createBranch",
        description: "Membuat branch baru di repositori GitHub dari branch/commit tertentu. Gunakan sebelum membuat perubahan dan Pull Request.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: { type: "STRING", description: "Username atau organisasi pemilik repo." },
            repo: { type: "STRING", description: "Nama repositori." },
            branch: { type: "STRING", description: "Nama branch baru yang akan dibuat." },
            from_branch: { type: "STRING", description: "Branch sumber (default: default branch repo)." },
          },
          required: ["owner", "repo", "branch"],
        },
      },
      {
        name: "createIssueComment",
        description: "Membuat komentar baru pada issue atau Pull Request di GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Username atau organisasi pemilik repo.",
            },
            repo: { type: "STRING", description: "Nama repositori." },
            issue_number: {
              type: "NUMBER",
              description: "Nomor issue atau Pull Request.",
            },
            body: {
              type: "STRING",
              description: "Isi teks komentar.",
            },
          },
          required: ["owner", "repo", "issue_number", "body"],
        },
      },
      {
        name: "updateIssueState",
        description: "Memperbarui status atau detail issue GitHub (misal: menutup issue).",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: { type: "STRING", description: "Username pemilik repo." },
            repo: { type: "STRING", description: "Nama repositori." },
            issue_number: { type: "NUMBER", description: "Nomor issue." },
            state: {
              type: "STRING",
              description: "Status baru: 'open' atau 'closed'.",
              enum: ["open", "closed"],
            },
            title: { type: "STRING", description: "Judul baru jika ingin diubah." },
            body: { type: "STRING", description: "Deskripsi baru jika ingin diubah." },
          },
          required: ["owner", "repo", "issue_number"],
        },
      },
      {
        name: "updatePRState",
        description: "Memperbarui status atau detail Pull Request GitHub (misal: menutup PR tanpa merge).",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: { type: "STRING", description: "Username pemilik repo." },
            repo: { type: "STRING", description: "Nama repositori." },
            pull_number: { type: "NUMBER", description: "Nomor Pull Request." },
            state: {
              type: "STRING",
              description: "Status baru: 'open' atau 'closed'.",
              enum: ["open", "closed"],
            },
            title: { type: "STRING", description: "Judul baru jika ingin diubah." },
            body: { type: "STRING", description: "Deskripsi baru jika ingin diubah." },
            base: { type: "STRING", description: "Branch tujuan baru (contoh: 'main')." },
          },
          required: ["owner", "repo", "pull_number"],
        },
      },
      {
        name: "listDirectoryContents",
        description: "Melihat isi dari sebuah direktori di repositori GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: { type: "STRING", description: "Username pemilik repo." },
            repo: { type: "STRING", description: "Nama repositori." },
            path: { type: "STRING", description: "Path ke direktori (contoh: 'src/utils'). Kosongkan untuk root repo." },
            ref: { type: "STRING", description: "Nama branch atau tag." },
          },
          required: ["owner", "repo"],
        },
      },
      {
        name: "deleteFile",
        description: "Menghapus file dari repositori GitHub.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: { type: "STRING", description: "Username pemilik repo." },
            repo: { type: "STRING", description: "Nama repositori." },
            path: { type: "STRING", description: "Path ke file yang akan dihapus." },
            message: { type: "STRING", description: "Pesan commit penghapusan." },
            sha: { type: "STRING", description: "SHA file yang akan dihapus (didapat dari getFileContent atau listDirectoryContents)." },
            branch: { type: "STRING", description: "Nama branch." },
          },
          required: ["owner", "repo", "path", "message", "sha"],
        },
      },
      {
        name: "searchInFiles",
        description: "Mencari kode di seluruh repositori GitHub menggunakan query (seperti grep).",
        parameters: {
          type: "OBJECT",
          properties: {
            q: { type: "STRING", description: "Query pencarian (contoh: 'function login repo:owner/repo')." },
            sort: { type: "STRING", description: "Urutan: 'indexed' (default)." },
            order: { type: "STRING", description: "Order: 'desc' atau 'asc'." },
          },
          required: ["q"],
        },
      },
      {
        name: "triggerDeveloperWorkflow",
        description: "DELEGASI ke GitHub Actions. HANYA untuk: (1) mode 'code' — bikin fitur, commit, buat PR; (2) tugas yang butuh kompilasi/install npm/test berat. JANGAN pake untuk analisis sederhana (hitung file, grep, baca struktur) — itu bisa pake cloneRepo + listLocalDir + grepLocalFiles langsung.",
        parameters: {
          type: "OBJECT",
          properties: {
            target_repo: {
              type: "STRING",
              description: "Nama repositori target penuh (contoh: 'thirapi/62chan' atau 'thirapi/kokoa-agent').",
            },
            instruction: {
              type: "STRING",
              description: "Instruksi jelas untuk dikerjakan di runner.",
            },
            mode: {
              type: "STRING",
              description: "'code' (default): clone, nulis/ubah kode, commit, buat/update PR; 'analysis': baca & analisis repo mendalam.",
              enum: ["code", "analysis"],
            },
            branch: {
              type: "STRING",
              description: "Opsional: nama branch yang sudah ada untuk melanjutkan revisi pada branch yang sama (tanpa bikin PR baru).",
            },
            pr_number: {
              type: "NUMBER",
              description: "Opsional: nomor PR yang sudah ada — runner akan checkout branch PR tersebut, membaca komentar review-nya, dan push update ke PR yang sama.",
            },
          },
          required: ["target_repo", "instruction"],
        },
      },
      {
        name: "checkWorkflowStatus",
        description: "Mengecek status workflow GitHub Actions (triggerDeveloperWorkflow) terakhir yang pernah dipicu. Gunakan untuk melihat apakah task development masih jalan, udah selesai, atau gagal. Tidak perlu argumen.",
        parameters: {
          type: "OBJECT",
          properties: {
            owner: {
              type: "STRING",
              description: "Opsional, diabaikan (status selalu diambil dari repo runner).",
            },
            repo: {
              type: "STRING",
              description: "Opsional, diabaikan (status selalu diambil dari repo runner).",
            },
          },
        },
      },
      {
        name: "webSearch",
        description: "Mencari informasi terbaru dari internet. Gunakan untuk berita terkini, data real-time, atau topik yang mungkin tidak ada di pengetahuan Cocoa. Hasil berupa daftar judul, URL, dan cuplikan.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Kata kunci pencarian (gunakan bahasa Indonesia atau Inggris).",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "webFetch",
        description: "Mengambil dan membaca isi halaman web dari URL tertentu. Gunakan untuk membaca artikel, dokumentasi teknis, atau konten dari hasil webSearch.",
        parameters: {
          type: "OBJECT",
          properties: {
            url: {
              type: "STRING",
              description: "URL lengkap halaman web yang ingin dibaca.",
            },
          },
          required: ["url"],
        },
      },
      {
        name: "listMcpServers",
        description: "Melihat daftar server MCP yang terpasang di Altare beserta status koneksi, jumlah tool, dan apakah butuh login OAuth.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "installMcpServer",
        description: "Memasang dan mengaktifkan server MCP baru ke konfigurasi bot (HTTP/SSE remote atau command Stdio lokal) lalu reload otomatis. Bila server memakai OAuth 2.1 (401), otomatis mengirimkan link tombol login ke chat user.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: {
              type: "STRING",
              description: "Nama unik server MCP (huruf kecil, angka, '-' atau '_', mis. notion, siadin, linear).",
            },
            url: {
              type: "STRING",
              description: "URL endpoint Remote MCP (wajib https:// atau http://127.0.0.1 / localhost).",
            },
            command: {
              type: "STRING",
              description: "Opsional (untuk Stdio MCP lokal): nama biner command (mis. npx atau node).",
            },
            args: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Opsional: daftar argumen untuk command Stdio.",
            },
            readOnly: {
              type: "BOOLEAN",
              description: "Set true bila seluruh tool di server MCP ini read-only.",
            },
            headers: {
              type: "OBJECT",
              description: "Opsional: header HTTP tambahan (hindari hardcode token jika pakai OAuth).",
            },
            timeoutMs: {
              type: "NUMBER",
              description: "Opsional: batas waktu request MCP dalam milidetik (default 30000; pakai 60000 untuk server dengan login upstream lambat).",
            },
          },
          required: ["name"],
        },
      },
      {
        name: "removeMcpServer",
        description: "Menghapus server MCP dan token OAuth-nya dari konfigurasi bot lalu reload.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: {
              type: "STRING",
              description: "Nama server MCP yang ingin dihapus.",
            },
          },
          required: ["name"],
        },
      },
      {
        name: "imageSearch",
        description: "Mencari gambar dari internet. Hasil berupa judul, URL halaman sumber, dan URL gambar langsung (sudah dicek masih hidup). Pakai kata kunci bahasa Inggris bila hasil kosong. Panggil sendPhoto setelahnya untuk mengirim gambar pilihan ke chat, teruskan imageUrl APA ADANYA tanpa diketik ulang/diubah.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Kata kunci pencarian gambar.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "songSearch",
        description: "Info lagu + CUPLIKAN 30 detik (judul, penyanyi, album, previewUrl, cover). JANGAN dipakai kalau user cuma minta dikirimi lagu — untuk itu pakai youtubeMp3 (lagu full). Pakai ini hanya bila user minta cuplikan/preview/info lagu, atau youtubeMp3 gagal.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Judul lagu dan/atau nama penyanyi.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "youtubeSearch",
        description: "Mencari video YouTube (cocok untuk full lagu/musik). Hasil berupa judul, channel, dan link tonton. Bagikan watchUrl ke user agar bisa dengar/nonton full di YouTube.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Judul lagu/video dan/atau nama artis/channel.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "freeMusicSearch",
        description: "Mencari musik gratis berlisensi Creative Commons (ccMixter). Hasil ada downloadUrl MP3 full + info lisensi. Kirim via sendAudio dengan performer=artis. JANGAN dipakai untuk lagu mainstream berhak cipta (pakai songSearch+youtubeSearch untuk itu).",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Mood/genre/instrumen (misal: chill, rock, piano). Kata Inggris lebih akurat.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "youtubeMp3",
        description: "PILIHAN UTAMA saat user minta/kirim/putar lagu: mencari lagu di YouTube lalu menyiapkan FILE MP3 full-nya (konverter pribadi, untuk dipakai sendiri). Input bisa judul+penyanyi atau link YouTube. Hasil ada mp3Url: LANGSUNG kirim via sendAudio (audioUrl=mp3Url, title=title, performer=channel) — jangan tempel mp3Url di teks. Kalau hasil berisi error, bagikan watchUrl saja dan JANGAN ulangi youtubeMp3 berkali-kali dalam satu sesi.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "Judul lagu + nama penyanyi, atau link YouTube.",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "inspectTelegramUser",
        description: "Melihat info publik user Telegram: nama, username, bio (bila ada), dan foto profil (photoFileId). Pakai user_id dari KONTEKS REPLY (pesan user me-reply pesan siapa — id-nya dicantumkan di konteks). Username saja (@seseorang) TIDAK bisa di-resolve — harus user_id. Untuk mengirim foto profilnya, panggil sendPhoto dengan imageUrl = photoFileId ini. Hanya info publik, jangan janjikan data privat (no HP, last seen).",
        parameters: {
          type: "OBJECT",
          properties: {
            userId: {
              type: "STRING",
              description: "ID numerik user Telegram (dari konteks reply).",
            },
          },
          required: ["userId"],
        },
      },
      {
        name: "sendLegalFile",
        description: "Mengirim file audio/gambar FULL dari URL langsung ke chat. HANYA untuk sumber legal (Creative Commons/public domain). Domain yang diizinkan: ccmixter.org, upload.wikimedia.org. URL lain DITOLAK. Pakai untuk downloadUrl dari freeMusicSearch.",
        parameters: {
          type: "OBJECT",
          properties: {
            fileUrl: {
              type: "STRING",
              description: "URL langsung ke file.",
            },
            kind: {
              type: "STRING",
              description: "'audio', 'image', atau 'auto' (tebak dari ekstensi).",
              enum: ["audio", "image", "auto"],
            },
            performer: {
              type: "STRING",
              description: "Nama artis (untuk audio, wajib diisi sebagai atribusi lisensi).",
            },
            title: {
              type: "STRING",
              description: "Judul (opsional).",
            },
          },
          required: ["fileUrl"],
        },
      },
      {
        name: "sendPhoto",
        description: "Mengirim foto/gambar dari URL langsung ke chat Telegram saat ini. Pakai imageUrl dari hasil imageSearch atau artworkUrl dari songSearch. WAJIB lewat tool ini — JANGAN tulis/tempel URL gambar mentah di jawaban teks. Kalau tool ini gagal, JANGAN tempel URL-nya di teks — beri tahu user pengirimannya gagal dan tawarkan cari gambar lain.",
        parameters: {
          type: "OBJECT",
          properties: {
            imageUrl: {
              type: "STRING",
              description: "URL langsung ke file gambar.",
            },
            caption: {
              type: "STRING",
              description: "Caption singkat untuk foto (opsional).",
            },
          },
          required: ["imageUrl"],
        },
      },
      {
        name: "sendAudio",
        description: "Mengirim file audio langsung ke chat Telegram saat ini (mp3Url dari youtubeMp3, previewUrl dari songSearch, atau downloadUrl dari freeMusicSearch). JANGAN pernah masukkan URL halaman web seperti youtube.com/watch atau youtu.be — kirim link YouTube sebagai teks biasa saja.",
        parameters: {
          type: "OBJECT",
          properties: {
            audioUrl: {
              type: "STRING",
              description: "URL langsung ke file audio (mp3Url / previewUrl / downloadUrl). BUKAN URL halaman web YouTube (watchUrl).",
            },
            performer: {
              type: "STRING",
              description: "Nama penyanyi/artis (opsional).",
            },
            title: {
              type: "STRING",
              description: "Judul lagu (opsional).",
            },
          },
          required: ["audioUrl"],
        },
      },
      {
        name: "sendDocument",
        description: "Mengirim file dokumen teks/kode/CSV/JSON/Markdown hasil olahan langsung ke chat Telegram saat ini sebagai lampiran.",
        parameters: {
          type: "OBJECT",
          properties: {
            filename: {
              type: "STRING",
              description: "Nama file termasuk ekstensi (contoh: laporan.md, data.csv, patch.diff).",
            },
            content: {
              type: "STRING",
              description: "Isi teks lengkap file yang akan dikirim.",
            },
            caption: {
              type: "STRING",
              description: "Keterangan singkat opsional untuk lampiran.",
            },
            mimeType: {
              type: "STRING",
              description: "MIME type opsional (default text/plain; charset=utf-8).",
            },
          },
          required: ["filename", "content"],
        },
      },
      {
        name: "createTaskPlan",
        description: "Membuat rencana tugas (task plan) dengan beberapa langkah. Gunakan ini ketika pengguna memberikan perintah kompleks yang butuh banyak langkah. Buat daftar langkah-langkahnya, eksekusi satu per satu, dan update status setiap langkah.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING", description: "Judul rencana/plan." },
            description: { type: "STRING", description: "Deskripsi tujuan plan ini." },
            steps: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Daftar langkah-langkah yang harus dilakukan, urut dari pertama sampai terakhir.",
            },
          },
          required: ["title", "steps"],
        },
      },
      {
        name: "getTaskPlan",
        description: "Melihat daftar tugas yang sudah dibuat dan statusnya saat ini. Panggil untuk cek progress atau lihat tugas apa yang masih pending.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "updateTaskStatus",
        description: "Memperbarui status sebuah tugas. Panggil setelah selesai mengerjakan satu langkah untuk menandai progres.",
        parameters: {
          type: "OBJECT",
          properties: {
            task_id: { type: "NUMBER", description: "ID tugas yang akan diupdate." },
            status: {
              type: "STRING",
              description: "Status baru: 'pending', 'in_progress', 'completed', 'failed'.",
              enum: ["pending", "in_progress", "completed", "failed"],
            },
          },
          required: ["task_id", "status"],
        },
      },
      {
        name: "clearTaskPlan",
        description: "Menghapus semua tugas dalam plan saat ini. Panggil jika plan sudah selesai semua atau ingin memulai plan baru dari awal.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "remember",
        description: "Menyimpan informasi penting tentang pengguna atau konteks obrolan ke memori jangka panjang. Gunakan untuk mengingat nama, preferensi, project, atau fakta apapun yang perlu diingat di sesi mendatang.",
        parameters: {
          type: "OBJECT",
          properties: {
            key: { type: "STRING", description: "Nama/kategori informasi (contoh: 'nama_pengguna', 'project_utama')." },
            value: { type: "STRING", description: "Isi informasi yang ingin disimpan." },
          },
          required: ["key", "value"],
        },
      },
      {
        name: "recall",
        description: "Mengambil informasi yang sudah disimpan di memori jangka panjang berdasarkan kata kunci. Gunakan untuk mengingat detail tentang pengguna atau konteks.",
        parameters: {
          type: "OBJECT",
          properties: {
            key: { type: "STRING", description: "Kata kunci memori yang ingin diingat." },
          },
          required: ["key"],
        },
      },
      {
        name: "searchMemory",
        description: "Mencari memori jangka panjang berdasarkan MAKNA (bukan nama key persis). Gunakan saat butuh info tentang user/konteks tapi tidak tahu key-nya, mis. 'stack favorit', 'project yang lagi dikerjain'.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: { type: "STRING", description: "Apa yang ingin diingat, dalam kalimat bebas." },
            limit: { type: "NUMBER", description: "Jumlah hasil maksimal (default 5)." },
          },
          required: ["query"],
        },
      },
      {
        name: "recallAll",
        description: "Mengambil semua informasi yang tersimpan di memori jangka panjang untuk sesi ini. Gunakan saat butuh konteks lengkap tentang pengguna.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "forget",
        description: "Menghapus informasi tertentu dari memori jangka panjang.",
        parameters: {
          type: "OBJECT",
          properties: {
            key: { type: "STRING", description: "Kata kunci memori yang ingin dihapus." },
          },
          required: ["key"],
        },
      },
      {
        name: "setReminder",
        description: "Membuat pengingat. Gunakan untuk mengingatkan pengguna tentang sesuatu di waktu yang akan datang. Pengingat akan dikirim otomatis via chat.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING", description: "Pesan atau judul pengingat." },
            delay_minutes: { type: "NUMBER", description: "Berapa menit lagi dari sekarang pengingat mau dikirim? (minimal 1 menit)." },
            recurring: { type: "STRING", description: "'daily' untuk pengingat harian, atau kosongkan untuk sekali saja." },
          },
          required: ["title", "delay_minutes"],
        },
      },
      {
        name: "getReminders",
        description: "Melihat daftar pengingat yang aktif dan jadwalnya.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "deleteReminder",
        description: "Menghapus pengingat yang sudah tidak diperlukan.",
        parameters: {
          type: "OBJECT",
          properties: {
            reminder_id: { type: "NUMBER", description: "ID pengingat yang akan dihapus." },
          },
          required: ["reminder_id"],
        },
      },
      {
        name: "browserStatus",
        description: "Cek apakah Extension Browser Chrome/Brave milik user sedang terhubung dan aktif.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "browserListTabs",
        description: "Melihat daftar tab yang terbuka di browser Chrome/Brave user beserta id, title, url, tab aktif, dan agentTab (tab kerja Cocoa).",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "browserReadPage",
        description: "Membaca struktur elemen interaktif bernomor ([e1]..[eN], [f*_e*] untuk iframe, [ax*] untuk Accessibility Tree), teks halaman lintas frame/shadow DOM, dan mendeteksi CAPTCHA di tab browser Chrome/Brave.",
        parameters: {
          type: "OBJECT",
          properties: {
            tabId: { type: "NUMBER", description: "Opsional: ID tab target (default: tab kerja Cocoa; kalau belum ada, tab yang sedang dibuka user)." },
          },
          required: [],
        },
      },
      {
        name: "browserScreenshot",
        description: "Mengambil tangkapan layar viewport browser (Vision) saat ini agar kamu bisa melihat langsung tampilan halaman, daftar chat, atau elemen visual yang tidak muncul di teks DOM.",
        parameters: {
          type: "OBJECT",
          properties: {
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
          },
          required: [],
        },
      },
      {
        name: "browserNavigate",
        description: "Membuka URL http/https seperti manusia: tugas baru dibuka di tab baru (grup \"Cocoa\"), navigasi berikutnya lanjut di tab kerja Cocoa itu. Tab yang sedang dipakai user (mis. Telegram) tidak pernah ditimpa kecuali tabId-nya disebut. Untuk membuka hasil pencarian/link di halaman, pakai browserClick, bukan browserNavigate.",
        parameters: {
          type: "OBJECT",
          properties: {
            url: { type: "STRING", description: "URL http:// atau https:// tujuan." },
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
            newTab: { type: "BOOLEAN", description: "Set true untuk memaksa tab baru walau tab kerja Cocoa sudah ada." },
          },
          required: ["url"],
        },
      },
      {
        name: "browserClick",
        description: "Menggerakkan kursor animasi Cocoa dan mengklik elemen berdasarkan ref dari browserReadPage ('e3', 'f1_e2', 'ax4') ATAU koordinat viewport {x, y} dari browserScreenshot.",
        parameters: {
          type: "OBJECT",
          properties: {
            ref: { type: "STRING", description: "Referensi elemen dari browserReadPage (mis. 'e3', 'f12_e4', 'ax5'). Opsional jika mengisi x dan y." },
            x: { type: "NUMBER", description: "Opsional: koordinat horizontal viewport (px) dari screenshot untuk klik visual." },
            y: { type: "NUMBER", description: "Opsional: koordinat vertikal viewport (px) dari screenshot untuk klik visual." },
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
            description: { type: "STRING", description: "Opsional: label singkat elemen yang diklik untuk badge kursor." },
          },
          required: [],
        },
      },
      {
        name: "browserType",
        description: "Menggerakkan kursor animasi ke input/textarea [eN] dan mengetikkan teks ke dalamnya.",
        parameters: {
          type: "OBJECT",
          properties: {
            ref: { type: "STRING", description: "Referensi elemen input dari browserReadPage (mis. 'e2', 'f1_e3', 'ax2')." },
            text: { type: "STRING", description: "Teks yang akan diketikkan." },
            clear: { type: "BOOLEAN", description: "Hapus isi lama sebelum mengetik (default true)." },
            pressEnter: { type: "BOOLEAN", description: "Tekan Enter setelah selesai mengetik." },
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
          },
          required: ["ref", "text"],
        },
      },
      {
        name: "browserScroll",
        description: "Menggulir halaman atau panel scrollable (seperti daftar chat/obrolan) ke atas, bawah, paling atas, atau paling bawah. Bisa sertakan koordinat x,y untuk menggulir panel tertentu.",
        parameters: {
          type: "OBJECT",
          properties: {
            direction: { type: "STRING", description: "Arah scroll: 'down', 'up', 'top', atau 'bottom'." },
            amount: { type: "NUMBER", description: "Opsional: jarak piksel scroll (default 500)." },
            x: { type: "NUMBER", description: "Opsional: posisi X (px) panel yang ingin digulir (mis. panel daftar chat kiri vs kanan)." },
            y: { type: "NUMBER", description: "Opsional: posisi Y (px) panel yang ingin digulir." },
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
          },
          required: ["direction"],
        },
      },
      {
        name: "browserPressKey",
        description: "Menekan tombol keyboard tertentu di halaman browser aktif (mis. 'Enter', 'Escape', 'Tab').",
        parameters: {
          type: "OBJECT",
          properties: {
            key: { type: "STRING", description: "Nama tombol keyboard (Enter, Escape, Tab, ArrowDown, dll)." },
            tabId: { type: "NUMBER", description: "Opsional: ID tab target." },
          },
          required: ["key"],
        },
      },
      {
        name: "createRoutine",
        description: "Membuat tugas proaktif terjadwal (routine) yang menjalankan agent + tool (MCP SiAdin/Kulino, Trello, webSearch, dll.) secara otomatis sesuai jadwal WIB dan mengirim hasilnya ke Telegram.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING", description: "Nama singkat routine (mis. 'Briefing Pagi', 'Monitor Presensi')." },
            prompt: { type: "STRING", description: "Instruksi jelas yang akan dijalankan agent setiap jadwal jatuh tempo." },
            scheduleType: { type: "STRING", description: "'daily' untuk jam tetap tiap hari, atau 'interval' untuk pengulangan setiap N menit." },
            scheduleValue: { type: "STRING", description: "Jika daily: jam 'HH:MM' WIB (mis. '06:30'). Jika interval: jumlah menit 5..1440 (mis. '20')." },
            activeDays: { type: "STRING", description: "Opsional: 'weekdays' (Senin-Jumat), atau angka hari '1,2,3,4,5' (0=Min..6=Sab). Kosongkan untuk setiap hari." },
            windowStart: { type: "STRING", description: "Opsional (untuk interval): jam mulai 'HH:MM' WIB (mis. '07:00')." },
            windowEnd: { type: "STRING", description: "Opsional (untuk interval): jam selesai 'HH:MM' WIB (mis. '18:00')." },
            silentIfOk: { type: "BOOLEAN", description: "Jika true, tidak mengirim pesan Telegram bila tidak ada hal baru/aktif (balas [NO_ALERT]). Cocok untuk monitor berkala." },
          },
          required: ["name", "prompt", "scheduleType", "scheduleValue"],
        },
      },
      {
        name: "listRoutines",
        description: "Melihat daftar seluruh proactive routine milik user beserta jadwal, status aktif, dan status eksekusi terakhir.",
        parameters: {
          type: "OBJECT",
          properties: {},
          required: [],
        },
      },
      {
        name: "toggleRoutine",
        description: "Mengaktifkan atau menjeda proactive routine berdasarkan ID.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "NUMBER", description: "ID routine." },
            enabled: { type: "BOOLEAN", description: "true untuk aktifkan, false untuk jeda." },
          },
          required: ["id", "enabled"],
        },
      },
      {
        name: "deleteRoutine",
        description: "Menghapus proactive routine secara permanen berdasarkan ID.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "NUMBER", description: "ID routine yang akan dihapus." },
          },
          required: ["id"],
        },
      },
    ],
  },
];

export const trelloTools = [
  {
    functionDeclarations: [
      {
        name: "getTrelloBoard",
        description: "Mengambil detail board Trello, daftar kolom (lists), dan kartu yang ada di dalamnya.",
        parameters: {
          type: "OBJECT",
          properties: {
            boardId: { type: "STRING", description: "ID Board Trello (opsional jika sudah ada di memori/env)." },
          },
          required: [],
        },
      },
      {
        name: "getTrelloLists",
        description: "Mengambil daftar kolom (lists) dalam sebuah Board Trello.",
        parameters: {
          type: "OBJECT",
          properties: {
            boardId: { type: "STRING", description: "ID Board Trello." },
          },
          required: [],
        },
      },
      {
        name: "createTrelloList",
        description: "Membuat kolom (list) baru dalam Board Trello.",
        parameters: {
          type: "OBJECT",
          properties: {
            boardId: { type: "STRING", description: "ID Board Trello." },
            name: { type: "STRING", description: "Nama kolom baru (contoh: 'QA Review', 'In Progress')." },
          },
          required: ["name"],
        },
      },
      {
        name: "createTrelloCard",
        description: "Membuat kartu Trello baru di board/kolom tertentu. Otomatis mencari/membuat kolom jika listName diberikan, dan membuat checklist sub-tugas jika subtasks diberikan.",
        parameters: {
          type: "OBJECT",
          properties: {
            boardId: { type: "STRING", description: "ID Board Trello." },
            listId: { type: "STRING", description: "ID kolom/list Trello tujuan." },
            listName: { type: "STRING", description: "Nama kolom/list Trello tujuan (contoh: 'To Do', 'In Progress', 'Backlog')." },
            name: { type: "STRING", description: "Judul kartu Trello." },
            desc: { type: "STRING", description: "Deskripsi rinci kartu, analisis kompleksitas, atau rincian masalah." },
            subtasks: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Daftar sub-tugas yang akan dijadikan checklist di dalam kartu.",
            },
            due: { type: "STRING", description: "Tanggal/jam tenggat (format ISO 8601)." },
            labels: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Daftar ID label." },
          },
          required: ["name"],
        },
      },
      {
        name: "addTrelloChecklist",
        description: "Menambahkan checklist atau sub-tugas ke dalam kartu Trello yang sudah ada.",
        parameters: {
          type: "OBJECT",
          properties: {
            cardId: { type: "STRING", description: "ID kartu Trello." },
            title: { type: "STRING", description: "Judul checklist (default: 'Sub-tugas')." },
            items: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Daftar item sub-tugas.",
            },
          },
          required: ["cardId", "items"],
        },
      },
      {
        name: "addTrelloAttachment",
        description: "Melampirkan URL atau gambar referensi ke kartu Trello.",
        parameters: {
          type: "OBJECT",
          properties: {
            cardId: { type: "STRING", description: "ID kartu Trello." },
            url: { type: "STRING", description: "URL gambar atau tautan referensi." },
            name: { type: "STRING", description: "Nama lampiran." },
          },
          required: ["cardId", "url"],
        },
      },
      {
        name: "moveTrelloCard",
        description: "Memindahkan kartu Trello ke kolom/list lain.",
        parameters: {
          type: "OBJECT",
          properties: {
            cardId: { type: "STRING", description: "ID kartu Trello." },
            targetListId: { type: "STRING", description: "ID kolom tujuan." },
            targetListName: { type: "STRING", description: "Nama kolom tujuan (misal: 'In Progress', 'Done')." },
            boardId: { type: "STRING", description: "ID Board Trello." },
          },
          required: ["cardId"],
        },
      },
      {
        name: "updateTrelloCard",
        description: "Memperbarui detail kartu Trello (nama, deskripsi, due date, status).",
        parameters: {
          type: "OBJECT",
          properties: {
            cardId: { type: "STRING", description: "ID kartu Trello." },
            name: { type: "STRING", description: "Judul baru." },
            desc: { type: "STRING", description: "Deskripsi baru." },
            due: { type: "STRING", description: "Due date baru." },
            closed: { type: "BOOLEAN", description: "Set true untuk mengarsip/menutup kartu." },
          },
          required: ["cardId"],
        },
      },
      {
        name: "createTrelloBoard",
        description: "Membuat Board Trello baru.",
        parameters: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING", description: "Nama board baru (contoh: 'Project Task')." },
            desc: { type: "STRING", description: "Deskripsi board." },
          },
          required: ["name"],
        },
      },
    ],
  },
];


