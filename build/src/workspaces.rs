//! Desktop project aliases and sidebar order, shared by live and archived lists.
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}
fn key(path: &str) -> String {
    path.trim_start_matches(r"\\?\")
        .replace('/', r"\")
        .trim_end_matches('\\')
        .to_lowercase()
}
#[derive(Default)]
struct Groups {
    items: Vec<Value>,
    by_id: HashMap<String, usize>,
    by_root: HashMap<String, usize>,
}
impl Groups {
    fn add<'a>(&mut self, id: &str, name: Option<&str>, paths: impl Iterator<Item = &'a str>) {
        if self.by_id.contains_key(id) {
            return;
        }
        let roots: Vec<_> = paths.filter(|path| Path::new(path).is_absolute()).collect();
        let Some(&path) = roots.first() else { return };
        let index = if let Some(&index) = self.by_root.get(&key(path)) {
            index
        } else {
            let name = name
                .filter(|s| !s.is_empty())
                .or_else(|| Path::new(path).file_name()?.to_str())
                .unwrap_or(path);
            self.items
                .push(json!({"path":path,"name":name,"roots":roots}));
            self.items.len() - 1
        };
        self.by_id.insert(id.to_owned(), index);
        for root in roots {
            self.by_root.insert(key(root), index);
        }
    }
    fn project(&mut self, thread: &mut Value, state: &Value, standalone: &HashSet<&str>) {
        let Some(id) = thread["id"].as_str() else {
            return;
        };
        let assigned = &state["thread-project-assignments"][id]["projectId"];
        let group = [&thread["projectId"], assigned]
            .into_iter()
            .filter_map(Value::as_str)
            .find_map(|id| self.by_id.get(id))
            .or_else(|| self.by_root.get(&key(thread["cwd"].as_str()?)))
            .filter(|_| !standalone.contains(id))
            .map(|&i| &self.items[i]);
        if let Some(group) = group {
            thread["workspace"] = group["path"].clone();
            thread["project"] = group["name"].clone();
        } else {
            thread["project"] = "单独会话".into();
        }
    }
}
pub fn group(state: &Value, request: &mut Value) -> Value {
    let mut groups = Groups::default();
    let projects = &state["local-projects"];
    let order = strings(&state["unified-sidebar-project-order-v1"])
        .map(|id| id.strip_prefix("codex:project:").unwrap_or(id));
    for id in order.chain(strings(&state["project-order"])).chain(
        projects
            .as_object()
            .into_iter()
            .flat_map(|map| map.keys())
            .map(String::as_str),
    ) {
        let project = &projects[id];
        groups.add(id, project["name"].as_str(), strings(&project["rootPaths"]));
    }
    for aliases in state["app-server-project-id-by-legacy-project-id-by-host"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
    {
        if let Some(aliases) = aliases.as_object() {
            for (old, new) in aliases {
                if let (Some(&index), Some(id)) = (groups.by_id.get(old), new.as_str()) {
                    groups.by_id.insert(id.to_owned(), index);
                }
            }
        }
    }
    for project in request["projects"].as_array().into_iter().flatten() {
        if let Some(id) = project["id"].as_str() {
            groups.add(
                id,
                project["name"].as_str(),
                project["roots"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|root| root["path"].as_str()),
            );
        }
    }
    for path in strings(&state["electron-saved-workspace-roots"]) {
        groups.add(
            path,
            state["electron-workspace-root-labels"][path].as_str(),
            std::iter::once(path),
        );
    }
    for path in strings(&request["explicit"]) {
        groups.add(path, None, std::iter::once(path));
    }
    let standalone: HashSet<_> = strings(&state["projectless-thread-ids"]).collect();
    let mut threads = request["threads"].take();
    let mut ids = HashSet::new();
    for thread in threads.as_array_mut().into_iter().flatten() {
        groups.project(thread, state, &standalone);
        if let Some(id) = thread["id"].as_str() {
            ids.insert(id.to_owned());
        }
    }
    let order = state
        .get("app-server-pinned-thread-order-v1")
        .filter(|v| !v.is_null())
        .unwrap_or(&state["pinned-thread-ids"]);
    let pinned: Vec<_> = strings(order).filter(|id| ids.contains(*id)).collect();
    json!({"workspaces":groups.items,"pinned":pinned,"threads":threads})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_multi_root_and_projectless_threads() {
        let state = json!({"local-projects":{"legacy":{"name":"A","rootPaths":["C:/one","C:/two"]}},"app-server-project-id-by-legacy-project-id-by-host":{"local":{"legacy":"new"}},"projectless-thread-ids":["c"],"pinned-thread-ids":["a","gone"]});
        let mut input = json!({"explicit":["C:/ONE"],"threads":[{"id":"a","projectId":"new"},{"id":"b","cwd":"C:/TWO"},{"id":"c","cwd":"C:/one"}]});
        let out = group(&state, &mut input);
        assert_eq!(out["workspaces"].as_array().unwrap().len(), 1);
        assert_eq!(out["threads"][0]["project"], "A");
        assert_eq!(out["threads"][1]["workspace"], "C:/one");
        assert_eq!(out["threads"][2]["project"], "单独会话");
        assert_eq!(out["pinned"], json!(["a"]));
    }
}
