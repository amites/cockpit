//! A project group's to-do (`cockpit todo` in a space whose `COCKPIT_GROUP` names a group): the group's tasks from the
//! hub's `groups` document, by project and section, completed, reopened, added, edited and moved through the hub's
//! `task_*` actions, which run the group's own todo tools. A move into a guarded section (Ready for Claude by default)
//! asks first, and the hub refuses it without that confirm. The Markdown to-do (`todo.md`) is untouched by any of it.

use std::rc::Rc;
use std::time::Duration;

use cockpit_core::bridge::Bridge;
use cockpit_core::hub::{self, Docs};
use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use serde_json::{Value, json};

/// The document a group's to-do follows.
pub const DOCS: [&str; 1] = ["groups"];
/// Sections a move into asks first, unless the group's to-do names its own (`todo.confirmSections`).
pub const CONFIRM_SECTIONS: [&str; 1] = ["Ready for Claude"];

/// One line of the list: a project's heading, a section's heading, or a task.
#[derive(Clone, Debug, PartialEq)]
pub enum Row {
    Project { name: String },
    Section { project: String, id: Option<String>, name: String },
    Task(Value),
}

/// The group's rows, by project then section (tasks with no section first), open tasks in their order; done ones only
/// when asked, and only tasks whose text holds the filter (any case).
pub fn rows(group: &Value, show_done: bool, filter: &str) -> Vec<Row> {
    let filter = filter.to_lowercase();
    let tasks: Vec<&Value> = group["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| show_done || t["done"] != true)
        .filter(|t| filter.is_empty() || t["text"].as_str().unwrap_or_default().to_lowercase().contains(&filter))
        .collect();
    let mut out = Vec::new();
    for project in group["projects"].as_array().into_iter().flatten() {
        let pid = project["id"].as_str().unwrap_or_default();
        let name = project["name"].as_str().unwrap_or(pid).to_string();
        let mut sections: Vec<(Option<String>, String)> = vec![(None, "No section".into())];
        sections.extend(
            project["sections"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| (s["id"].as_str().map(str::to_string), s["name"].as_str().unwrap_or_default().to_string())),
        );
        let in_project: Vec<&&Value> = tasks.iter().filter(|t| t["projectId"].as_str() == Some(pid)).collect();
        if in_project.is_empty() && !filter.is_empty() {
            continue;
        }
        out.push(Row::Project { name: name.clone() });
        for (sid, sname) in sections {
            let mut here: Vec<&Value> = in_project.iter().filter(|t| t["sectionId"].as_str() == sid.as_deref()).map(|t| **t).collect();
            if here.is_empty() && (sid.is_none() || !filter.is_empty()) {
                continue;
            }
            here.sort_by_key(|t| (t["done"] == true, t["order"].as_i64().unwrap_or(0)));
            out.push(Row::Section { project: pid.to_string(), id: sid, name: sname });
            out.extend(here.into_iter().map(|t| Row::Task(t.clone())));
        }
    }
    out
}

/// Whether moving into the section asks first.
pub fn is_guarded(confirm: &[String], section: &str) -> bool {
    confirm.iter().any(|s| s.eq_ignore_ascii_case(section.trim()))
}

/// What is open over the list.
#[derive(Clone, Debug, PartialEq)]
pub enum Mode {
    List,
    /// Typing a filter.
    Filter,
    /// Typing a new task's text, for this project and section.
    Add {
        project: String,
        section: Option<String>,
    },
    /// Editing a task's text.
    Edit(Value),
    /// Picking the section a task moves to.
    Move {
        task: Value,
        at: usize,
    },
    /// Asking before a move into a guarded section.
    Confirm {
        task: Value,
        section: String,
        name: String,
    },
    /// Asking before a new task goes straight into a guarded section.
    ConfirmAdd {
        project: String,
        section: String,
        name: String,
        text: String,
    },
}

/// Sends one hub action: (action, args, armed confirm key).
pub type Send = Box<dyn Fn(&str, Vec<Value>, Option<String>)>;

pub struct GroupApp {
    pub id: String,
    pub group: Value,
    pub confirm: Vec<String>,
    pub show_done: bool,
    pub filter: String,
    pub mode: Mode,
    pub input: String,
    pub cursor: usize,
    pub note: String,
    send: Send,
    docs: Option<Docs>,
    bridge: Option<Rc<Bridge>>,
}

impl GroupApp {
    /// The group's to-do, following the hub's `groups` document and acting through the hub.
    pub fn start(id: &str) -> Self {
        let bridge = Rc::new(Bridge::default());
        let caller = bridge.clone();
        // The refresh is the inbox's action; the rest are the to-do's.
        let send: Send = Box::new(move |action, args, armed| {
            let app = if action == "request_refresh" { "inbox" } else { "todo" };
            caller.call(action, app, action, args, armed);
        });
        let mut app = Self::with(id, Value::Null, confirm_sections(id), send);
        app.docs = Some(hub::subscribe(&DOCS));
        app.bridge = Some(bridge);
        app.pump();
        app
    }

    /// A group's to-do over given data, its actions handed to `send` (for tests).
    pub fn with(id: &str, group: Value, confirm: Vec<String>, send: Send) -> Self {
        let mut app = Self {
            id: id.to_string(),
            group,
            confirm,
            show_done: false,
            filter: String::new(),
            mode: Mode::List,
            input: String::new(),
            cursor: 0,
            note: String::new(),
            send,
            docs: None,
            bridge: None,
        };
        app.cursor = app.first_task().unwrap_or(0);
        app
    }

    pub fn rows(&self) -> Vec<Row> {
        rows(&self.group, self.show_done, &self.filter)
    }

    fn first_task(&self) -> Option<usize> {
        self.rows().iter().position(|r| matches!(r, Row::Task(_)))
    }

    /// The task under the cursor.
    pub fn task(&self) -> Option<Value> {
        match self.rows().get(self.cursor) {
            Some(Row::Task(t)) => Some(t.clone()),
            _ => None,
        }
    }

    /// The project and section the cursor is in: its task's, or the heading's.
    fn place(&self) -> Option<(String, Option<String>)> {
        let rows = self.rows();
        rows[..=self.cursor.min(rows.len().saturating_sub(1))].iter().rev().find_map(|r| match r {
            Row::Task(t) => Some((t["projectId"].as_str()?.to_string(), t["sectionId"].as_str().map(str::to_string))),
            Row::Section { project, id, .. } => Some((project.clone(), id.clone())),
            Row::Project { .. } => None,
        })
    }

    /// A section's name in a project.
    fn section_name(&self, project: &str, section: &str) -> Option<String> {
        self.group["projects"]
            .as_array()?
            .iter()
            .filter(|p| p["id"] == project)
            .flat_map(|p| p["sections"].as_array().into_iter().flatten())
            .find(|s| s["id"] == section)?["name"]
            .as_str()
            .map(str::to_string)
    }

    /// The sections a task can move to: its project's, in order.
    pub fn targets(&self, task: &Value) -> Vec<(String, String)> {
        self.group["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["id"] == task["projectId"])
            .flat_map(|p| p["sections"].as_array().into_iter().flatten())
            .filter_map(|s| Some((s["id"].as_str()?.to_string(), s["name"].as_str().unwrap_or_default().to_string())))
            .collect()
    }

    fn act(&mut self, action: &str, args: Vec<Value>, armed: Option<String>) {
        (self.send)(action, args, armed);
    }

    fn step(&mut self, by: isize) {
        let rows = self.rows();
        let tasks: Vec<usize> = rows.iter().enumerate().filter(|(_, r)| matches!(r, Row::Task(_))).map(|(i, _)| i).collect();
        if tasks.is_empty() {
            self.cursor = 0;
            return;
        }
        let at = tasks.iter().position(|i| *i >= self.cursor).unwrap_or(tasks.len() - 1) as isize;
        let next = (at + by).clamp(0, tasks.len() as isize - 1) as usize;
        self.cursor = tasks[next];
    }

    /// One key; true quits.
    pub fn key(&mut self, key: KeyEvent) -> bool {
        if key.kind == KeyEventKind::Release {
            return false;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            return true;
        }
        match self.mode.clone() {
            Mode::List => return self.list_key(key),
            Mode::Filter => self.text_key(key, |app, text| {
                app.filter = text;
                app.cursor = app.first_task().unwrap_or(0);
            }),
            Mode::Add { project, section } => self.text_key(key, move |app, text| {
                let text = text.trim().to_string();
                if text.is_empty() {
                    return;
                }
                let guarded = section.as_ref().and_then(|s| app.section_name(&project, s)).filter(|name| is_guarded(&app.confirm, name));
                match (guarded, section) {
                    (Some(name), Some(section)) => app.mode = Mode::ConfirmAdd { project, section, name, text },
                    (_, section) => {
                        let group = app.id.clone();
                        app.act("task_add", vec![json!(group), json!({"projectId": project, "sectionId": section, "text": text})], None);
                    }
                }
            }),
            Mode::ConfirmAdd { project, section, name, text } => {
                if key.code == KeyCode::Char('y') {
                    let group = self.id.clone();
                    let armed = format!("add-{section}");
                    self.act("task_add", vec![json!(group), json!({"projectId": project, "sectionId": section, "text": text})], Some(armed));
                    self.note = format!("adding into {name}");
                } else {
                    self.note = "not added".into();
                }
                self.mode = Mode::List;
            }
            Mode::Edit(task) => self.text_key(key, move |app, text| {
                if !text.trim().is_empty() && Some(text.trim()) != task["text"].as_str() {
                    app.act("task_update", vec![task.clone(), json!({"text": text.trim()})], None);
                }
            }),
            Mode::Move { task, at } => self.move_key(key, task, at),
            // Only y answers yes: Enter opened the dialog, so a repeat or a double press must not answer it.
            Mode::Confirm { task, section, name } => match key.code {
                KeyCode::Char('y') => {
                    let armed = format!("move-{}", text(&task["key"]));
                    self.act("task_move", vec![task, json!({"sectionId": section})], Some(armed));
                    self.note = format!("moving to {name}");
                    self.mode = Mode::List;
                }
                _ => {
                    self.note = "not moved".into();
                    self.mode = Mode::List;
                }
            },
        }
        false
    }

    fn list_key(&mut self, key: KeyEvent) -> bool {
        match key.code {
            KeyCode::Char('q') | KeyCode::Esc => return true,
            KeyCode::Down | KeyCode::Char('j') => self.step(1),
            KeyCode::Up | KeyCode::Char('k') => self.step(-1),
            KeyCode::Char(' ') | KeyCode::Char('x') => {
                if let Some(task) = self.task() {
                    let action = if task["done"] == true { "task_reopen" } else { "task_complete" };
                    self.act(action, vec![task], None);
                }
            }
            KeyCode::Char('a') => {
                if let Some((project, section)) = self.place() {
                    self.input.clear();
                    self.mode = Mode::Add { project, section };
                }
            }
            KeyCode::Char('e') => {
                if let Some(task) = self.task() {
                    self.input = text(&task["text"]);
                    self.mode = Mode::Edit(task);
                }
            }
            KeyCode::Char('m') => {
                if let Some(task) = self.task()
                    && !self.targets(&task).is_empty()
                {
                    self.mode = Mode::Move { task, at: 0 };
                }
            }
            KeyCode::Char('o') | KeyCode::Enter => {
                if let Some(url) = self.task().and_then(|t| t["url"].as_str().map(str::to_string)) {
                    self.act("open_link", vec![json!(url)], None);
                }
            }
            KeyCode::Char('/') => {
                self.input = self.filter.clone();
                self.mode = Mode::Filter;
            }
            KeyCode::Char('d') => {
                self.show_done = !self.show_done;
                self.cursor = self.first_task().unwrap_or(0);
            }
            KeyCode::Char('r') => (self.send)("request_refresh", vec![], None),
            _ => {}
        }
        false
    }

    fn text_key(&mut self, key: KeyEvent, done: impl FnOnce(&mut Self, String)) {
        match key.code {
            KeyCode::Esc => self.mode = Mode::List,
            KeyCode::Enter => {
                let text = std::mem::take(&mut self.input);
                self.mode = Mode::List;
                done(self, text);
            }
            KeyCode::Backspace => {
                self.input.pop();
            }
            KeyCode::Char(c) => self.input.push(c),
            _ => {}
        }
    }

    fn move_key(&mut self, key: KeyEvent, task: Value, at: usize) {
        let targets = self.targets(&task);
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => self.mode = Mode::List,
            KeyCode::Down | KeyCode::Char('j') => self.mode = Mode::Move { task, at: (at + 1).min(targets.len().saturating_sub(1)) },
            KeyCode::Up | KeyCode::Char('k') => self.mode = Mode::Move { task, at: at.saturating_sub(1) },
            KeyCode::Enter => {
                let Some((section, name)) = targets.get(at).cloned() else {
                    self.mode = Mode::List;
                    return;
                };
                if task["sectionId"].as_str() == Some(section.as_str()) {
                    self.mode = Mode::List;
                } else if is_guarded(&self.confirm, &name) {
                    self.mode = Mode::Confirm { task, section, name };
                } else {
                    self.act("task_move", vec![task, json!({"sectionId": section})], None);
                    self.note = format!("moving to {name}");
                    self.mode = Mode::List;
                }
            }
            _ => {}
        }
    }

    /// Takes in the hub's new versions and the actions' replies; true when anything changed.
    pub fn pump(&mut self) -> bool {
        let mut changed = false;
        if let Some(docs) = self.docs.as_mut()
            && docs.pump()
        {
            self.group = docs.get("groups").map(|g| g[self.id.as_str()].clone()).unwrap_or(Value::Null);
            let len = self.rows().len();
            if self.cursor >= len {
                self.cursor = self.first_task().unwrap_or(0);
            }
            changed = true;
        }
        if let Some(bridge) = &self.bridge {
            while let Ok(reply) = bridge.replies.try_recv() {
                self.note = reply.error.unwrap_or(reply.note);
                changed = true;
            }
        }
        changed
    }

    pub fn draw(&mut self, frame: &mut Frame) {
        let [head, body, foot] = Layout::vertical([Constraint::Length(1), Constraint::Min(1), Constraint::Length(1)]).areas(frame.area());
        let name = self.group["name"].as_str().unwrap_or(&self.id).to_string();
        let fresh = &self.group["fresh"]["todo"];
        let state = match fresh["error"].as_str() {
            Some(error) => Span::styled(format!("  {error}"), Style::default().fg(Color::Red)),
            None if fresh["at"].is_number() => Span::styled("  up to date", Style::default().add_modifier(Modifier::DIM)),
            None => Span::styled("  waiting for the first read", Style::default().add_modifier(Modifier::DIM)),
        };
        let open = self.group["tasks"].as_array().map_or(0, |t| t.iter().filter(|t| t["done"] != true).count());
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(format!("{name} · to-do"), Style::default().add_modifier(Modifier::BOLD)),
                Span::raw(format!("  {open} open")),
                state,
            ])),
            head,
        );

        let rows = self.rows();
        let items: Vec<ListItem> = rows
            .iter()
            .map(|row| match row {
                Row::Project { name } => ListItem::new(Line::styled(name.clone(), Style::default().add_modifier(Modifier::BOLD))),
                Row::Section { name, .. } => ListItem::new(Line::styled(format!("  {name}"), Style::default().fg(Color::Cyan))),
                Row::Task(t) => {
                    let mark = if t["done"] == true { "[x]" } else { "[ ]" };
                    let due = t["due"].as_str().map(|d| format!("  {d}")).unwrap_or_default();
                    ListItem::new(Line::from(vec![
                        Span::raw(format!("    {mark} {}", text(&t["text"]))),
                        Span::styled(due, Style::default().add_modifier(Modifier::DIM)),
                    ]))
                }
            })
            .collect();
        let mut state = ListState::default().with_selected((!rows.is_empty()).then_some(self.cursor));
        frame.render_stateful_widget(List::new(items).highlight_style(Style::default().add_modifier(Modifier::REVERSED)), body, &mut state);

        let footer = match &self.mode {
            Mode::List if !self.note.is_empty() => self.note.clone(),
            Mode::List => "space done · a add · e edit · m move · o open · / filter · d done · r refresh · q quit".into(),
            Mode::Filter => format!("filter: {}▏", self.input),
            Mode::Add { .. } => format!("new task: {}▏", self.input),
            Mode::Edit(_) => format!("edit: {}▏", self.input),
            Mode::Move { task, at } => {
                let names: Vec<String> = self.targets(task).iter().enumerate().map(|(i, (_, n))| if i == *at { format!("[{n}]") } else { n.clone() }).collect();
                format!("move to: {}  (j/k, enter)", names.join("  "))
            }
            Mode::Confirm { name, .. } => format!("move into {name}? It can start an agent on the task. y/n"),
            Mode::ConfirmAdd { name, .. } => format!("add into {name}? It can start an agent on the task. y/n"),
        };
        frame.render_widget(Paragraph::new(footer), foot);
    }
}

fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// The group's guarded sections, from the config file (the group's `todo.confirmSections`).
fn confirm_sections(id: &str) -> Vec<String> {
    let config = cockpit_core::files::load(&cockpit_core::files::config_dir().join("config.json")).unwrap_or(Value::Null);
    let group = config["groups"].as_array().into_iter().flatten().find(|g| g["id"] == id).cloned().unwrap_or(Value::Null);
    confirm_of(&group["todo"])
}

/// A to-do section's guarded sections: its `confirmSections`, `CONFIRM_SECTIONS` when it names none.
pub fn confirm_of(todo: &Value) -> Vec<String> {
    match todo["confirmSections"].as_array() {
        Some(list) => list.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        None => CONFIRM_SECTIONS.iter().map(|s| s.to_string()).collect(),
    }
}

impl cockpit_core::term::App for GroupApp {
    fn draw(&mut self, frame: &mut Frame) {
        GroupApp::draw(self, frame);
    }

    fn event(&mut self, event: Event) -> bool {
        match event {
            Event::Key(key) => self.key(key),
            _ => false,
        }
    }

    fn tick(&mut self) -> bool {
        self.pump()
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(500)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use super::*;

    fn group() -> Value {
        json!({"name": "Acme",
            "projects": [{"id": "p1", "name": "Acme", "sections": [{"id": "s-hold", "name": "On Hold"}, {"id": "s-ready", "name": "Ready for Claude"}]},
                         {"id": "p2", "name": "Acme - Pending", "sections": []}],
            "tasks": [
                {"key": "t1", "text": "Ship it", "done": false, "projectId": "p1", "sectionId": "s-hold", "order": 2, "url": "https://todo/t1", "group": "acme"},
                {"key": "t2", "text": "Loose", "done": false, "projectId": "p1", "sectionId": null, "order": 1, "group": "acme"},
                {"key": "t3", "text": "Later", "done": false, "projectId": "p2", "sectionId": null, "group": "acme"},
                {"key": "t9", "text": "Done one", "done": true, "projectId": "p1", "sectionId": "s-hold", "group": "acme"}],
            "fresh": {"todo": {"at": 1}}})
    }

    type Sent = Rc<RefCell<Vec<(String, Vec<Value>, Option<String>)>>>;

    fn app() -> (GroupApp, Sent) {
        let sent: Sent = Rc::default();
        let log = sent.clone();
        let send: Send = Box::new(move |a, args, armed| log.borrow_mut().push((a.to_string(), args, armed)));
        (GroupApp::with("acme", group(), CONFIRM_SECTIONS.iter().map(|s| s.to_string()).collect(), send), sent)
    }

    fn press(app: &mut GroupApp, code: KeyCode) {
        app.key(KeyEvent::new(code, KeyModifiers::NONE));
    }

    fn type_text(app: &mut GroupApp, text: &str) {
        for c in text.chars() {
            press(app, KeyCode::Char(c));
        }
    }

    #[test]
    fn rows_go_by_project_then_section_with_done_ones_hidden() {
        let names: Vec<String> = rows(&group(), false, "")
            .iter()
            .map(|r| match r {
                Row::Project { name } => format!("# {name}"),
                Row::Section { name, .. } => format!("## {name}"),
                Row::Task(t) => text(&t["key"]),
            })
            .collect();
        assert_eq!(names, ["# Acme", "## No section", "t2", "## On Hold", "t1", "## Ready for Claude", "# Acme - Pending", "## No section", "t3"]);
        assert!(rows(&group(), true, "").iter().any(|r| matches!(r, Row::Task(t) if t["key"] == "t9")));
        let found = rows(&group(), false, "SHIP");
        assert_eq!(found.iter().filter(|r| matches!(r, Row::Task(_))).count(), 1);
        assert!(!found.iter().any(|r| matches!(r, Row::Project { name } if name == "Acme - Pending")));
    }

    #[test]
    fn space_completes_and_reopens_through_the_hub() {
        let (mut app, sent) = app();
        assert_eq!(app.task().unwrap()["key"], "t2");
        press(&mut app, KeyCode::Char(' '));
        assert_eq!(sent.borrow()[0].0, "task_complete");
        assert_eq!(sent.borrow()[0].1[0]["key"], "t2");
        app.show_done = true;
        app.cursor = app.rows().iter().position(|r| matches!(r, Row::Task(t) if t["key"] == "t9")).unwrap();
        press(&mut app, KeyCode::Char('x'));
        assert_eq!(sent.borrow()[1].0, "task_reopen");
    }

    #[test]
    fn add_goes_into_the_cursors_section() {
        let (mut app, sent) = app();
        press(&mut app, KeyCode::Down);
        assert_eq!(app.task().unwrap()["key"], "t1");
        press(&mut app, KeyCode::Char('a'));
        type_text(&mut app, "New one");
        press(&mut app, KeyCode::Enter);
        let (action, args, _) = sent.borrow()[0].clone();
        assert_eq!(action, "task_add");
        assert_eq!(args, vec![json!("acme"), json!({"projectId": "p1", "sectionId": "s-hold", "text": "New one"})]);
    }

    #[test]
    fn edit_sends_only_a_changed_text_and_esc_cancels() {
        let (mut app, sent) = app();
        press(&mut app, KeyCode::Char('e'));
        press(&mut app, KeyCode::Enter);
        assert!(sent.borrow().is_empty());
        press(&mut app, KeyCode::Char('e'));
        type_text(&mut app, "!");
        press(&mut app, KeyCode::Esc);
        assert!(sent.borrow().is_empty());
        press(&mut app, KeyCode::Char('e'));
        type_text(&mut app, " now");
        press(&mut app, KeyCode::Enter);
        assert_eq!(sent.borrow()[0].1[1], json!({"text": "Loose now"}));
    }

    #[test]
    fn a_move_into_a_guarded_section_asks_and_sends_the_confirm_key() {
        let (mut app, sent) = app();
        press(&mut app, KeyCode::Char('m'));
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        assert!(matches!(app.mode, Mode::Confirm { .. }));
        assert!(sent.borrow().is_empty(), "nothing moves before the answer");
        press(&mut app, KeyCode::Char('n'));
        assert!(sent.borrow().is_empty());
        // Enter, the key that opened the dialog, never answers it.
        press(&mut app, KeyCode::Char('m'));
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        assert!(sent.borrow().is_empty(), "a second Enter confirmed: {:?}", sent.borrow());
        press(&mut app, KeyCode::Char('m'));
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('y'));
        let (action, args, armed) = sent.borrow()[0].clone();
        assert_eq!((action.as_str(), armed.as_deref()), ("task_move", Some("move-t2")));
        assert_eq!(args[1], json!({"sectionId": "s-ready"}));
    }

    #[test]
    fn adding_into_a_guarded_section_asks_first() {
        let (mut app, sent) = app();
        app.cursor = app.rows().iter().position(|r| matches!(r, Row::Section { name, .. } if name == "Ready for Claude")).unwrap();
        press(&mut app, KeyCode::Char('a'));
        type_text(&mut app, "Go");
        press(&mut app, KeyCode::Enter);
        assert!(matches!(app.mode, Mode::ConfirmAdd { .. }));
        assert!(sent.borrow().is_empty());
        press(&mut app, KeyCode::Char('y'));
        let (action, args, armed) = sent.borrow()[0].clone();
        assert_eq!((action.as_str(), armed.as_deref()), ("task_add", Some("add-s-ready")));
        assert_eq!(args[1]["sectionId"], "s-ready");
    }

    #[test]
    fn an_unguarded_move_goes_at_once_and_the_same_section_is_no_move() {
        let (mut app, sent) = app();
        press(&mut app, KeyCode::Char('m'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(sent.borrow()[0].0, "task_move");
        assert_eq!(sent.borrow()[0].2, None);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Char('m'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(sent.borrow().len(), 1, "t1 is already On Hold");
    }

    #[test]
    fn the_screen_names_the_group_and_its_sections() {
        let (mut app, _) = app();
        let screen = cockpit_core::testing::render(&mut app, 70, 14);
        assert!(screen.contains("Acme · to-do  3 open  up to date"), "{screen}");
        assert!(screen.contains("Ready for Claude") && screen.contains("[ ] Ship it"), "{screen}");
        assert!(!screen.contains("Done one"), "{screen}");
    }
}
