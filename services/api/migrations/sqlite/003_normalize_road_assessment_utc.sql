-- Normalize legacy road_assessments.observed_at timestamps (e.g. +07:00 or variable precision)
-- into canonical 27-character UTC ISO-8601 strings (YYYY-MM-DDTHH:MM:SS.ffffffZ) while preserving
-- all 6 microsecond digits so lexicographical ordering matches true chronological order (BE-05-01, R2-10).
WITH normalized AS (
    SELECT
        rowid AS rid,
        strftime('%Y-%m-%dT%H:%M:%S', observed_at) AS utc_sec,
        CASE
            WHEN instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') > 0 THEN
                substr(
                    CASE
                        WHEN instr(
                            substr(
                                substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                            ),
                            '+'
                        ) > 0 THEN
                            substr(
                                substr(
                                    substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                    instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                ),
                                1,
                                instr(
                                    substr(
                                        substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                        instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                    ),
                                    '+'
                                ) - 1
                            )
                        WHEN instr(
                            substr(
                                substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                            ),
                            '-'
                        ) > 0 THEN
                            substr(
                                substr(
                                    substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                    instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                ),
                                1,
                                instr(
                                    substr(
                                        substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                        instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                    ),
                                    '-'
                                ) - 1
                            )
                        WHEN instr(
                            upper(
                                substr(
                                    substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                    instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                )
                            ),
                            'Z'
                        ) > 0 THEN
                            substr(
                                substr(
                                    substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                    instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                ),
                                1,
                                instr(
                                    upper(
                                        substr(
                                            substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                            instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                                        )
                                    ),
                                    'Z'
                                ) - 1
                            )
                        ELSE
                            substr(
                                substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1),
                                instr(substr(replace(observed_at, ' ', 'T'), instr(replace(observed_at, ' ', 'T'), 'T') + 1), '.') + 1
                            )
                    END || '000000',
                    1,
                    6
                )
            ELSE '000000'
        END AS frac_us
    FROM road_assessments
    WHERE observed_at NOT GLOB '????-??-??T??:??:??.??????Z'
      AND strftime('%Y-%m-%dT%H:%M:%S', observed_at) IS NOT NULL
)
UPDATE road_assessments
SET observed_at = (
    SELECT utc_sec || '.' || frac_us || 'Z'
    FROM normalized
    WHERE normalized.rid = road_assessments.rowid
)
WHERE rowid IN (SELECT rid FROM normalized);
