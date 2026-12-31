//! Persist the same per-profile v1 records that the Node Host reads.
use serde_json::{Value, json};
use std::{fs, io, path::Path};

pub fn persist(directory: &Path, request: &Value) -> io::Result<()> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let key = request["key"]
        .as_str()
        .filter(|key| key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(invalid)?;
    let path = directory.join(format!("{key}.json"));
    if request["remove"] == true {
        return match fs::remove_file(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        };
    }
    let records = request["records"].as_array().ok_or_else(invalid)?;
    for record in records {
        let fields = record["fields"].as_array().ok_or_else(invalid)?;
        if fields.iter().any(|field| field["isSecret"] == true) {
            return Err(invalid());
        }
    }
    fs::create_dir_all(directory)?;
    crate::devices::write_json(&path, &json!({"version":1,"records":records}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn v1_rejects_secrets_and_keeps_previous_records() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let key = crate::devices::token_key("fixture");
        let path = dir.join(format!("{key}.json"));
        let mut request = json!({"key":key,"records":[{"fields":[],"status":"uncertain"}]});
        persist(&dir, &request).unwrap();
        let original = fs::read(&path).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&original).unwrap()["version"],
            1
        );
        request["records"][0]["fields"] = json!([{"isSecret":true}]);
        assert!(persist(&dir, &request).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        persist(&dir, &json!({"key":key,"remove":true})).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
