//! Parsing of user-typed page selections such as `1-3, 5`.

use crate::error::AppError;

/// Parse a page selection into 1-based page numbers in the order written.
///
/// Order and duplicates are preserved: `"3, 1-2, 3"` yields `[3, 1, 2, 3]`. Every page number
/// must exist in a document of `total_pages` pages.
pub fn parse_page_ranges(input: &str, total_pages: usize) -> Result<Vec<usize>, AppError> {
    let mut pages = Vec::new();
    for (start, end) in check_bounds(parse_range_tokens(input)?, total_pages)? {
        pages.extend(start..=end);
    }
    Ok(pages)
}

/// Parse a comma-separated list of ranges, keeping each range as its own group.
///
/// Used by Split: `"1-3, 4-8"` yields `[[1, 2, 3], [4, 5, 6, 7, 8]]`.
pub fn parse_range_groups(input: &str, total_pages: usize) -> Result<Vec<Vec<usize>>, AppError> {
    let mut groups = Vec::new();
    for (start, end) in check_bounds(parse_range_tokens(input)?, total_pages)? {
        groups.push((start..=end).collect());
    }
    Ok(groups)
}

fn parse_range_tokens(input: &str) -> Result<Vec<(usize, usize)>, AppError> {
    let mut ranges = Vec::new();
    for raw in input.split(',') {
        let token = raw.trim();
        if token.is_empty() {
            return Err(AppError::InvalidRange(format!(
                "empty entry in \"{}\"",
                input.trim()
            )));
        }
        let (start, end) = match token.split_once('-') {
            Some((left, right)) => (parse_page_number(left)?, parse_page_number(right)?),
            None => {
                let page = parse_page_number(token)?;
                (page, page)
            }
        };
        if start > end {
            return Err(AppError::InvalidRange(format!(
                "range \"{token}\" starts after it ends"
            )));
        }
        ranges.push((start, end));
    }
    Ok(ranges)
}

fn parse_page_number(raw: &str) -> Result<usize, AppError> {
    let token = raw.trim();
    if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(AppError::InvalidRange(format!(
            "invalid page number \"{token}\""
        )));
    }
    let page = token
        .parse::<usize>()
        .map_err(|_| AppError::InvalidRange(format!("page number \"{token}\" is too large")))?;
    if page == 0 {
        return Err(AppError::InvalidRange(
            "page numbers start at 1".to_string(),
        ));
    }
    Ok(page)
}

fn check_bounds(
    ranges: Vec<(usize, usize)>,
    total_pages: usize,
) -> Result<Vec<(usize, usize)>, AppError> {
    if total_pages == 0 {
        return Err(AppError::InvalidRange("document has no pages".to_string()));
    }
    for &(start, end) in &ranges {
        if end > total_pages {
            return Err(AppError::InvalidRange(format!(
                "page {end} is out of bounds (document has {total_pages} page(s))"
            )));
        }
        debug_assert!(start >= 1 && start <= end);
    }
    Ok(ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pages_and_ranges_in_order() {
        assert_eq!(parse_page_ranges("1-3, 5", 5).ok(), Some(vec![1, 2, 3, 5]));
        assert_eq!(parse_page_ranges(" 2 , 4-5 ", 5).ok(), Some(vec![2, 4, 5]));
        assert_eq!(parse_page_ranges("4", 4).ok(), Some(vec![4]));
        assert_eq!(
            parse_page_ranges("3, 1-2, 3", 5).ok(),
            Some(vec![3, 1, 2, 3])
        );
    }

    #[test]
    fn parses_range_groups_separately() {
        assert_eq!(
            parse_range_groups("1-3, 4-8", 8).ok(),
            Some(vec![vec![1, 2, 3], vec![4, 5, 6, 7, 8]])
        );
        assert_eq!(
            parse_range_groups(" 3 , 1-2 ", 3).ok(),
            Some(vec![vec![3], vec![1, 2]])
        );
    }

    #[test]
    fn rejects_malformed_input() {
        for input in [
            "", "   ", "1,,3", "0", "1-0", "5-3", "a", "1-", "-2", "1-2-3", "+1", "1 2",
        ] {
            assert!(
                matches!(parse_page_ranges(input, 10), Err(AppError::InvalidRange(_))),
                "input {input:?} should be rejected"
            );
        }
    }

    #[test]
    fn rejects_out_of_bounds_pages() {
        assert!(matches!(
            parse_page_ranges("6", 5),
            Err(AppError::InvalidRange(_))
        ));
        assert!(matches!(
            parse_page_ranges("4-9", 5),
            Err(AppError::InvalidRange(_))
        ));
        assert!(matches!(
            parse_page_ranges("1", 0),
            Err(AppError::InvalidRange(_))
        ));
        assert!(matches!(
            parse_range_groups("1-2, 7", 5),
            Err(AppError::InvalidRange(_))
        ));
        assert!(matches!(
            parse_page_ranges("99999999999999999999999999", 5),
            Err(AppError::InvalidRange(_))
        ));
    }
}
