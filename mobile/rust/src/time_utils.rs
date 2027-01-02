//! Zero-dependency calendar and ISO-8601 / RFC-3339 date-time helpers.
//!
//! Used by `foreign_merge.rs` (session durations) and `automerge_ops.rs`
//! (exclusive cycle-week guards and habit tick month matching).

/// Strict `YYYY-MM-DD` calendar date validation (exactly 10 ASCII bytes,
/// real Gregorian calendar date, rejects e.g. `2026-02-30` or whitespace).
pub fn parse_iso_date(s: &str) -> Option<(i32, u32, u32)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y = parse_u32_digits(&b[0..4])? as i32;
    let m = parse_u32_digits(&b[5..7])?;
    let d = parse_u32_digits(&b[8..10])?;
    if !is_valid_ymd(y, m, d) {
        return None;
    }
    Some((y, m, d))
}

/// Checks whether a valid `YYYY-MM-DD` tick belongs to `(cycle_month_0_based, cycle_year)`.
pub fn is_tick_in_cycle_month(tick: &str, cycle_month_0_based: i32, cycle_year: i32) -> bool {
    match parse_iso_date(tick) {
        Some((y, m, _)) => y == cycle_year && (m as i32 - 1) == cycle_month_0_based,
        None => false,
    }
}

/// Returns `(month_0_based, year)` of the exclusive cycle holding `today_iso`'s
/// Monday-to-Sunday week (the month of its Sunday), matching Desktop's
/// `getExclusiveCycleForDate` / `todayCycleMonth`.
pub fn today_cycle_month(today_iso: &str) -> Option<(i32, i32)> {
    let (y, m, d) = parse_iso_date(today_iso)?;
    let days = days_from_civil(y, m, d);
    // 1970-01-01 (days == 0) was Thursday -> dow = 4 (0=Sun, 1=Mon, ..., 6=Sat).
    let dow = (days + 4).rem_euclid(7);
    let days_to_sunday = if dow == 0 { 0 } else { 7 - dow };
    let (sy, sm, _sd) = civil_from_days(days + days_to_sunday);
    Some((sm as i32 - 1, sy))
}

/// Parses an ISO-8601 / RFC-3339 timestamp into `(epoch_millis, has_timezone)`.
///
/// Accepts:
/// - `YYYY-MM-DD[T|t| ]HH:MM:SS`
/// - Optional fractional seconds `.d` through `.ddddddddd` (1..=9 digits; Dart
///   emits 6 microsecond digits by default)
/// - Optional timezone suffix: `Z`, `z`, `[+-]HH:MM`, or `[+-]HHMM`
/// - Timezone-less local ISO strings (Dart `DateTime.now().toIso8601String()`),
///   returning `has_timezone = false` with naive UTC milliseconds.
pub fn parse_rfc3339_millis(s: &str) -> Option<(i64, bool)> {
    let b = s.trim().as_bytes();
    if b.len() < 19 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    if !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let y = parse_u32_digits(&b[0..4])? as i32;
    let m = parse_u32_digits(&b[5..7])?;
    let d = parse_u32_digits(&b[8..10])?;
    if !is_valid_ymd(y, m, d) {
        return None;
    }
    let hh = parse_u32_digits(&b[11..13])?;
    let mm = parse_u32_digits(&b[14..16])?;
    let ss = parse_u32_digits(&b[17..19])?;
    if hh > 23 || mm > 59 || ss > 59 {
        return None;
    }

    let mut idx = 19;
    let mut ms: i64 = 0;
    if idx < b.len() && b[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac_len = idx - frac_start;
        if frac_len == 0 || frac_len > 9 {
            return None;
        }
        // Take up to first 3 digits, right-padded with zeros to milliseconds.
        let mut mul: i64 = 100;
        for &digit in &b[frac_start..(frac_start + frac_len.min(3))] {
            ms += (digit - b'0') as i64 * mul;
            mul /= 10;
        }
    }

    let (offset_secs, has_tz): (i64, bool) = if idx == b.len() {
        (0, false)
    } else if matches!(b[idx], b'Z' | b'z') && idx + 1 == b.len() {
        (0, true)
    } else if matches!(b[idx], b'+' | b'-') {
        let sign: i64 = if b[idx] == b'+' { 1 } else { -1 };
        let rest = &b[idx + 1..];
        let (off_h, off_m) = if rest.len() == 5 && rest[2] == b':' {
            (parse_u32_digits(&rest[0..2])?, parse_u32_digits(&rest[3..5])?)
        } else if rest.len() == 4 {
            (parse_u32_digits(&rest[0..2])?, parse_u32_digits(&rest[2..4])?)
        } else {
            return None;
        };
        if off_h > 23 || off_m > 59 {
            return None;
        }
        (sign * ((off_h as i64) * 3600 + (off_m as i64) * 60), true)
    } else {
        return None;
    };

    let days = days_from_civil(y, m, d);
    let secs = days
        .checked_mul(86_400)?
        .checked_add((hh as i64) * 3600 + (mm as i64) * 60 + (ss as i64))?
        .checked_sub(offset_secs)?;
    let total_ms = secs.checked_mul(1000)?.checked_add(ms)?;
    Some((total_ms, has_tz))
}

/// Computes rounded focus session duration in minutes, matching Desktop's
/// `Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 60000)` floored at 0.
pub fn session_minutes_from_iso(started_at: &str, ended_at: &str) -> i64 {
    let Some((start_ms, start_tz)) = parse_rfc3339_millis(started_at) else {
        return 0;
    };
    let Some((end_ms, end_tz)) = parse_rfc3339_millis(ended_at) else {
        return 0;
    };
    // Avoid mixing timezone-aware and naive-local timestamps if mismatched.
    if start_tz != end_tz {
        return 0;
    }
    let diff_ms = end_ms - start_ms;
    if diff_ms <= 0 {
        return 0;
    }
    ((diff_ms as i128 + 30_000) / 60_000) as i64
}

fn parse_u32_digits(bytes: &[u8]) -> Option<u32> {
    let mut val: u32 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val * 10 + (b - b'0') as u32;
    }
    Some(val)
}

fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn is_valid_ymd(y: i32, m: u32, d: u32) -> bool {
    (1..=9999).contains(&y) && (1..=12).contains(&m) && d >= 1 && d <= days_in_month(y, m)
}

/// Howard Hinnant's civil-from/to-days algorithm (days since 1970-01-01).
pub fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = (y as i64) - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y as i32, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_iso_date_rejects_impossible_calendar_dates() {
        assert_eq!(parse_iso_date("2026-02-28"), Some((2026, 2, 28)));
        assert_eq!(parse_iso_date("2024-02-29"), Some((2024, 2, 29)));
        assert_eq!(parse_iso_date("2026-02-29"), None);
        assert_eq!(parse_iso_date("2026-02-30"), None);
        assert_eq!(parse_iso_date(" 2026-02-28"), None);
        assert_eq!(parse_iso_date("2026-2-28"), None);
    }

    #[test]
    fn today_cycle_month_matches_desktop_exclusive_weeks() {
        // Dec 27, 2026 is Sunday -> stays December 2026 (month 11)
        assert_eq!(today_cycle_month("2026-12-27"), Some((11, 2026)));
        // Dec 28, 2026 is Monday -> Sunday is Jan 3, 2027 -> January 2027 (month 0)
        assert_eq!(today_cycle_month("2026-12-28"), Some((0, 2027)));
        // Aug 31, 2026 is Monday -> Sunday is Sep 6, 2026 -> September 2026 (month 8)
        assert_eq!(today_cycle_month("2026-08-31"), Some((8, 2026)));
        // Pre-1970 safe modulo check
        assert_eq!(today_cycle_month("1969-12-29"), Some((0, 1970)));
    }

    #[test]
    fn parse_rfc3339_supports_dart_microseconds_and_naive_local_iso() {
        assert_eq!(
            session_minutes_from_iso("2026-08-05T09:00:00.000Z", "2026-08-05T09:25:00.000Z"),
            25
        );
        // 6-digit Dart microseconds with Z
        assert_eq!(
            session_minutes_from_iso(
                "2026-08-05T09:00:00.123456Z",
                "2026-08-05T09:40:00.123456Z"
            ),
            40
        );
        // 6-digit Dart local ISO without timezone suffix
        assert_eq!(
            session_minutes_from_iso("2026-08-05T14:00:00.123456", "2026-08-05T14:25:00.123456"),
            25
        );
        // Offset conversion
        assert_eq!(
            session_minutes_from_iso(
                "2026-08-05T16:00:00+07:00",
                "2026-08-05T09:25:00Z"
            ),
            25
        );
        // Exact JS Math.round tie-breaking at 30_000 ms (0.5 min -> 1) and 29_999 ms (-> 0)
        assert_eq!(
            session_minutes_from_iso("2026-08-05T09:00:00.000Z", "2026-08-05T09:00:30.000Z"),
            1
        );
        assert_eq!(
            session_minutes_from_iso("2026-08-05T09:00:00.000Z", "2026-08-05T09:00:29.999Z"),
            0
        );
        // Negative / invalid -> 0
        assert_eq!(
            session_minutes_from_iso("2026-08-05T09:25:00Z", "2026-08-05T09:00:00Z"),
            0
        );
        assert_eq!(session_minutes_from_iso("bogus", "2026-08-05T09:00:00Z"), 0);
    }
}
