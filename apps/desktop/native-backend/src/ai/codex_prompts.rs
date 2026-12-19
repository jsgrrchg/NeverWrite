//! Compatibility for local slash prompts missing from the adapter's catalog.
use super::*;
use std::sync::LazyLock;

#[derive(Default)]
pub(super) struct Prompts {
    directory: Option<PathBuf>,
    templates: Mutex<BTreeMap<String, String>>,
}

impl Prompts {
    pub(super) fn new(env: &HashMap<String, String>) -> Self {
        let home = env
            .get("CODEX_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
            .filter(|path| path.is_absolute())
            .or_else(|| home_dir().map(|home| home.join(".codex")));
        Self {
            directory: home.map(|home| home.join("prompts")),
            ..Default::default()
        }
    }

    pub(super) fn merge(&self, commands: &mut Value) {
        let Some(commands) = commands.as_array_mut() else {
            return;
        };
        let mut templates = self.templates.lock().unwrap();
        templates.clear();
        let Some(files) = self
            .directory
            .as_ref()
            .and_then(|dir| std::fs::read_dir(dir).ok())
        else {
            return;
        };
        let advertised: HashSet<_> = commands
            .iter()
            .filter_map(|cmd| cmd["name"].as_str())
            .map(|name| name.trim_start_matches('/').to_owned())
            .collect();
        let mut local = BTreeMap::new();
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("md")
                || !file
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.len() <= 1024 * 1024)
            {
                continue;
            }
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if advertised.contains(name) || name.contains(char::is_whitespace) {
                continue;
            }
            let Ok(body) = std::fs::read_to_string(&path) else {
                continue;
            };
            let body = body.replace("\r\n", "\n");
            let (header, template) = body
                .strip_prefix("---\n")
                .and_then(|s| s.split_once("\n---\n"))
                .unwrap_or(("", &body));
            let field = |key: &str| {
                header
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(k, _)| k.trim() == key)
                    .map(|(_, v)| v.trim().trim_matches(['"', '\'']))
                    .unwrap_or("")
            };
            let mut command = json!({"name":name, "description":field("description")});
            let hint = field("argument-hint");
            if !hint.is_empty() || template.contains('$') {
                command["input"] = json!({"hint":hint});
            }
            local.insert(name.to_owned(), command);
            templates.insert(name.to_owned(), template.to_string());
        }
        commands.extend(local.into_values());
    }

    pub(super) fn expand(&self, prompt: &mut [ContentBlock]) -> Result<(), String> {
        let Some(ContentBlock::Text(block)) = prompt.last_mut() else {
            return Ok(());
        };
        let Some(command) = block.text.strip_prefix('/') else {
            return Ok(());
        };
        let (name, rest) = command
            .split_once(char::is_whitespace)
            .unwrap_or((command, ""));
        let Some(template) = self.templates.lock().unwrap().get(name).cloned() else {
            return Ok(());
        };
        let args = shlex::split(rest).ok_or_else(|| format!("Unclosed quote in /{name}"))?;
        let named: HashMap<_, _> = args.iter().filter_map(|arg| arg.split_once('=')).collect();
        static VARIABLE: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r"\$(?:\$|[1-9]|[A-Z][A-Z0-9_]*)").unwrap());
        let mut output = String::new();
        let mut cursor = 0;
        for variable in VARIABLE.find_iter(&template) {
            output.push_str(&template[cursor..variable.start()]);
            let key = &variable.as_str()[1..];
            match key {
                "$" => output.push_str("$$"),
                "ARGUMENTS" => output.push_str(&args.join(" ")),
                _ if key.as_bytes()[0].is_ascii_digit() => {
                    let index = usize::from(key.as_bytes()[0] - b'1');
                    if let Some(arg) = args.get(index) {
                        output.push_str(arg);
                    }
                }
                _ => output.push_str(
                    named
                        .get(key)
                        .ok_or_else(|| format!("Missing {key}=value for /{name}"))?,
                ),
            }
            cursor = variable.end();
        }
        output.push_str(&template[cursor..]);
        block.text = output;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_commands_respect_upstream_names_and_expand_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("prompts")).unwrap();
        for (name, body) in [
            ("review", "custom"),
            ("draft", "---\ndescription: Draft\n---\nMake $TOPIC"),
            ("pair", "$1 and $2 ($ARGUMENTS)"),
        ] {
            std::fs::write(dir.path().join(format!("prompts/{name}.md")), body).unwrap();
        }
        let catalog = Prompts::new(&HashMap::from([(
            "CODEX_HOME".into(),
            dir.path().display().to_string(),
        )]));
        let mut commands = json!([{"name":"review","description":"upstream"}]);
        catalog.merge(&mut commands);
        assert_eq!(commands.as_array().unwrap().len(), 3);
        assert_eq!(commands[1]["description"], "Draft");
        for (text, expected) in [
            ("/review", "/review"),
            ("/draft TOPIC='a $1'", "Make a $1"),
            ("/pair x y", "x and y (x y)"),
        ] {
            let mut prompt = vec![ContentBlock::from(text)];
            catalog.expand(&mut prompt).unwrap();
            assert_eq!(json!(prompt)[0]["text"], expected);
        }
        assert!(catalog.expand(&mut [ContentBlock::from("/draft")]).is_err());
    }
}
