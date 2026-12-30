CREATE TABLE IF NOT EXISTS daftar_drpp_tracking (
    tahun INTEGER NOT NULL,
    workbook TEXT NOT NULL,
    activated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tahun, workbook)
);

CREATE TABLE IF NOT EXISTS daftar_drpp_baseline (
    tahun INTEGER NOT NULL,
    workbook TEXT NOT NULL,
    no_antri TEXT NOT NULL,
    file_id TEXT NOT NULL,
    PRIMARY KEY (tahun, workbook, no_antri, file_id),
    FOREIGN KEY (tahun, workbook) REFERENCES daftar_drpp_tracking (tahun, workbook)
);

CREATE TABLE IF NOT EXISTS daftar_drpp_opened (
    user_id INTEGER NOT NULL REFERENCES poriku_users(id) ON DELETE CASCADE,
    tahun INTEGER NOT NULL,
    workbook TEXT NOT NULL,
    no_antri TEXT NOT NULL,
    file_id TEXT NOT NULL,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, tahun, workbook, no_antri, file_id)
);

ALTER TABLE daftar_drpp_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE daftar_drpp_baseline ENABLE ROW LEVEL SECURITY;
ALTER TABLE daftar_drpp_opened ENABLE ROW LEVEL SECURITY;
