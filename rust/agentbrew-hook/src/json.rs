//! A strict JSON reader for hook events.
//!
//! It keeps object keys and string values, which is all a native front reads.
//! A number is kept for the deadline's `timeout`. Any input that `jq` and Python
//! could read in different ways (invalid UTF-8, a lone surrogate, text after
//! the value) is an error, so the caller starts the hook script instead.

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    Str(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    /// The value of `key`. The last duplicate wins, as in `jq` and Python.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(entries) => entries.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

const MAX_DEPTH: usize = 128;

/// Reads one JSON value with nothing but whitespace around it.
pub fn parse(input: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(input).ok()?;
    let mut reader = Reader { bytes: text.as_bytes(), at: 0 };
    reader.space();
    let value = reader.value(0)?;
    reader.space();
    (reader.at == reader.bytes.len()).then_some(value)
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

/// Keep the original bytes of JSON-RPC ids and results, including large integers.
pub fn fields(input: &str) -> Option<Vec<(String, &str)>> {
    let mut reader = Reader { bytes: input.as_bytes(), at: 0 };
    reader.space();
    if reader.peek()? != b'{' {
        return None;
    }
    let fields = reader.object(0, |_, range| &input[range])?;
    reader.space();
    (reader.at == input.len()).then_some(fields)
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn word(&mut self, word: &str, value: Value) -> Option<Value> {
        let end = self.at + word.len();
        (self.bytes.get(self.at..end)? == word.as_bytes()).then(|| {
            self.at = end;
            value
        })
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > MAX_DEPTH {
            return None;
        }
        match self.peek()? {
            b'{' => self.object(depth, |value, _| value).map(Value::Object),
            b'[' => self.array(depth),
            b'"' => self.string().map(Value::Str),
            b't' => self.word("true", Value::Bool(true)),
            b'f' => self.word("false", Value::Bool(false)),
            b'n' => self.word("null", Value::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn object<T>(
        &mut self,
        depth: usize,
        keep: impl Fn(Value, std::ops::Range<usize>) -> T,
    ) -> Option<Vec<(String, T)>> {
        self.at += 1;
        let mut entries = Vec::new();
        self.space();
        if self.peek()? == b'}' {
            self.at += 1;
            return Some(entries);
        }
        loop {
            self.space();
            if self.peek()? != b'"' {
                return None;
            }
            let key = self.string()?;
            self.space();
            if self.peek()? != b':' {
                return None;
            }
            self.at += 1;
            self.space();
            let start = self.at;
            let value = self.value(depth + 1)?;
            entries.push((key, keep(value, start..self.at)));
            self.space();
            match self.peek()? {
                b',' => self.at += 1,
                b'}' => {
                    self.at += 1;
                    return Some(entries);
                }
                _ => return None,
            }
        }
    }

    fn array(&mut self, depth: usize) -> Option<Value> {
        self.at += 1;
        let mut items = Vec::new();
        self.space();
        if self.peek()? == b']' {
            self.at += 1;
            return Some(Value::Array(items));
        }
        loop {
            self.space();
            items.push(self.value(depth + 1)?);
            self.space();
            match self.peek()? {
                b',' => self.at += 1,
                b']' => {
                    self.at += 1;
                    return Some(Value::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        match self.peek()? {
            b'0' => self.at += 1,
            b'1'..=b'9' => {
                self.digits();
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            if self.digits() == 0 {
                return None;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.at]).ok()?;
        let number: f64 = text.parse().ok()?;
        // `jq` keeps the number as written. One that an `f64` may not hold
        // becomes NaN, so no comparison here can call it equal to another.
        let mantissa = text.split(['e', 'E']).next()?;
        let long = mantissa.bytes().filter(u8::is_ascii_digit).count() > 15;
        let underflow = number == 0.0 && mantissa.bytes().any(|b| matches!(b, b'1'..=b'9'));
        Some(Value::Number(if long || underflow { f64::NAN } else { number }))
    }

    fn hex4(&mut self) -> Option<u32> {
        let digits = self.bytes.get(self.at..self.at + 4)?;
        let text = std::str::from_utf8(digits).ok()?;
        if !text.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.at += 4;
        u32::from_str_radix(text, 16).ok()
    }

    fn string(&mut self) -> Option<String> {
        self.at += 1;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let byte = self.peek()?;
            self.at += 1;
            match byte {
                b'"' => return String::from_utf8(out).ok(),
                b'\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    let c = match escape {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => self.unicode()?,
                        _ => return None,
                    };
                    out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
                }
                0..=0x1f => return None,
                _ => out.push(byte),
            }
        }
    }

    /// One `\uXXXX` escape, or a surrogate pair. A lone surrogate is an error.
    fn unicode(&mut self) -> Option<char> {
        let first = self.hex4()?;
        if !(0xd800..0xe000).contains(&first) {
            return char::from_u32(first);
        }
        if first >= 0xdc00 || self.bytes.get(self.at..self.at + 2)? != b"\\u" {
            return None;
        }
        self.at += 2;
        let second = self.hex4()?;
        if !(0xdc00..0xe000).contains(&second) {
            return None;
        }
        char::from_u32(0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: Option<&Value>) -> Option<&str> {
        match value {
            Some(Value::Str(s)) => Some(s),
            _ => None,
        }
    }

    #[test]
    fn reads_a_hook_event() {
        let event = parse(
            br#" {"hook_event_name":"PreToolUse","tool_name":"Bash",
                 "tool_input":{"command":"git status","run_in_background":false,"timeout":5e3},
                 "list":[1,[true,null],{"a":"b"}]} "#,
        )
        .unwrap();
        assert_eq!(text(event.get("tool_name")), Some("Bash"));
        let input = event.get("tool_input").unwrap();
        assert_eq!(text(input.get("command")), Some("git status"));
        assert_eq!(input.get("run_in_background"), Some(&Value::Bool(false)));
        assert_eq!(input.get("timeout"), Some(&Value::Number(5000.0)));
        assert!(matches!(event.get("list"), Some(Value::Array(items)) if items.len() == 3));
        assert_eq!(event.get("missing"), None);
    }

    #[test]
    fn decodes_escapes_and_surrogate_pairs() {
        let value = parse(br#""a\"b\\c\/d\n\t\u0041\u00e9\ud83d\ude00""#).unwrap();
        assert_eq!(value, Value::Str("a\"b\\c/d\n\tA\u{e9}\u{1f600}".to_string()));
    }

    #[test]
    fn the_last_duplicate_key_wins() {
        let value = parse(br#"{"a":"first","a":"second"}"#).unwrap();
        assert_eq!(text(value.get("a")), Some("second"));
    }

    #[test]
    fn rejects_what_other_readers_read_differently() {
        let bad: [&[u8]; 16] = [
            b"",
            b"{",
            b"{} {}",
            b"{}x",
            b"{\"a\":1,}",
            b"[1,]",
            b"{'a':1}",
            b"\"\\ud800\"",
            b"\"\\udc00\\ud800\"",
            b"\"\\x41\"",
            b"\"a\nb\"",
            b"01",
            b"1.",
            b"NaN",
            b"\xef\xbb\xbf{}",
            b"\"\xff\"",
        ];
        for input in bad {
            assert_eq!(parse(input), None, "{:?}", String::from_utf8_lossy(input));
        }
    }

    #[test]
    fn rejects_deep_nesting_without_a_stack_overflow() {
        let deep = "[".repeat(100_000);
        assert_eq!(parse(deep.as_bytes()), None);
    }
}
