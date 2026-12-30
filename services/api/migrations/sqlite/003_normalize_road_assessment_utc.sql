-- Normalize legacy road_assessments.observed_at timestamps (e.g. +07:00 or variable precision)
-- into canonical 27-character UTC ISO-8601 strings (YYYY-MM-DDTHH:MM:SS.ffffffZ) while preserving
-- all 6 microsecond digits without SQLite millisecond rounding on .999500-.999999 (BE-05-01, R2-10).
WITH base AS (
    SELECT
        rowid AS rid,
        replace(observed_at, ' ', 'T') AS ts
    FROM road_assessments
    WHERE observed_at NOT GLOB '????-??-??T??:??:??.??????Z'
      AND strftime('%Y-%m-%dT%H:%M:%S', observed_at) IS NOT NULL
),
split_dot AS (
    SELECT
        rid,
        ts,
        CASE
            WHEN instr(ts, 'T') > 0
             AND instr(substr(ts, instr(ts, 'T') + 1), '.') > 0
            THEN instr(ts, 'T') + instr(substr(ts, instr(ts, 'T') + 1), '.')
            ELSE 0
        END AS dot_pos
    FROM base
),
split_frac AS (
    SELECT
        rid,
        dot_pos,
        CASE WHEN dot_pos > 0 THEN substr(ts, 1, dot_pos - 1) ELSE ts END AS pre_dot,
        CASE WHEN dot_pos > 0 THEN substr(ts, dot_pos + 1) ELSE '' END AS after_dot
    FROM split_dot
),
tz_split AS (
    SELECT
        rid,
        dot_pos,
        pre_dot,
        after_dot,
        CASE
            WHEN dot_pos = 0 THEN 0
            WHEN instr(after_dot, '+') > 0 THEN instr(after_dot, '+')
            WHEN instr(after_dot, '-') > 0 THEN instr(after_dot, '-')
            WHEN instr(upper(after_dot), 'Z') > 0 THEN instr(upper(after_dot), 'Z')
            ELSE 0
        END AS tz_pos
    FROM split_frac
),
normalized AS (
    SELECT
        rid,
        -- Strip fractional seconds before strftime so SQLite never rounds .999500-.999999 up by +1s
        strftime(
            '%Y-%m-%dT%H:%M:%S',
            CASE
                WHEN dot_pos = 0 THEN pre_dot
                WHEN tz_pos > 0 THEN pre_dot || substr(after_dot, tz_pos)
                ELSE pre_dot
            END
        ) AS utc_sec,
        CASE
            WHEN dot_pos = 0 THEN '000000'
            WHEN tz_pos > 0 THEN substr(substr(after_dot, 1, tz_pos - 1) || '000000', 1, 6)
            ELSE substr(after_dot || '000000', 1, 6)
        END AS frac_us
    FROM tz_split
)
UPDATE road_assessments
SET observed_at = (
    SELECT utc_sec || '.' || frac_us || 'Z'
    FROM normalized
    WHERE normalized.rid = road_assessments.rowid
)
WHERE rowid IN (SELECT rid FROM normalized WHERE utc_sec IS NOT NULL);
