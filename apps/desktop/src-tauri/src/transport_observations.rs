//! Bounded state-only transport observations for a startup-validated QA profile.
//! Production invocations fail before opening a file. No path or free text is accepted.
use crate::smoke_isolation::{self, Isolation};
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, fs, io::Write, sync::Mutex};

const CAPACITY: usize = 256;
static OBSERVATIONS: Mutex<VecDeque<TransportObservation>> = Mutex::new(VecDeque::new());

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TransportObservation {
    at: u64,
    peer: Option<String>,
    generation: u32,
    relay_connected: bool,
    relay_member: bool,
    rtc_state: Option<RtcState>,
    ice_state: Option<IceState>,
    channel_state: Option<ChannelState>,
    present: bool,
    reason: Reason,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RtcState {
    New,
    Connecting,
    Connected,
    Disconnected,
    Failed,
    Closed,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum IceState {
    New,
    Checking,
    Connected,
    Completed,
    Failed,
    Disconnected,
    Closed,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum ChannelState {
    Connecting,
    Open,
    Closing,
    Closed,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Reason {
    RelayReady,
    RelayJoined,
    RelayLeft,
    RelayDown,
    RtcState,
    ChannelOpen,
    ChannelClose,
    ChannelError,
    DisconnectGraceStart,
    DisconnectGraceExpired,
    PeerRemoved,
    Stop,
    PeerCreated,
    NegotiationFallback,
}

impl TransportObservation {
    fn validate(&self) -> Result<(), String> {
        if self.at == 0 || self.at > 9_007_199_254_740_991 {
            return Err("QA observation timestamp must be a positive safe integer".into());
        }
        if let Some(peer) = &self.peer {
            let alias = peer
                .strip_prefix('p')
                .ok_or("QA observation peer must be anonymous")?;
            if alias.is_empty()
                || alias.len() > 6
                || alias.starts_with('0')
                || !alias.bytes().all(|b| b.is_ascii_digit())
            {
                return Err("QA observation peer must be an anonymous p1..p999999 alias".into());
            }
        }
        Ok(())
    }
}

fn push_bounded(records: &mut VecDeque<TransportObservation>, observation: TransportObservation) {
    records.push_back(observation);
    while records.len() > CAPACITY {
        records.pop_front();
    }
}

fn persist(qa: &Isolation, records: &VecDeque<TransportObservation>) -> Result<(), String> {
    if records.len() > CAPACITY {
        return Err("QA observation ring exceeds its limit".into());
    }
    for record in records {
        record.validate()?;
    }
    // The only destination comes from the previously validated run, role and
    // process generation. Recheck the directory so a replaced junction fails closed.
    if qa
        .run_root
        .canonicalize()
        .map_err(|_| "QA observation directory is unavailable")?
        != qa.run_root
    {
        return Err("QA observation directory no longer matches its validated run".into());
    }
    let target = qa.run_root.join(format!(
        "{}.transport-observations-g{}.json",
        qa.role, qa.generation
    ));
    match fs::symlink_metadata(&target) {
        Ok(metadata) => {
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || target
                    .canonicalize()
                    .map_err(|_| "QA observation file is unavailable")?
                    != target
            {
                return Err("QA observation target must remain a file inside this run".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("QA observation target cannot be inspected".into()),
    }
    let serialized = serde_json::to_vec(records).map_err(|_| "cannot serialize QA observations")?;
    // A finite typed record schema and 256-entry ring also bound the on-disk payload.
    if serialized.len() > 128 * 1024 {
        return Err("QA observation file exceeds its size limit".into());
    }
    let mut temporary = tempfile::Builder::new()
        .prefix(".transport-observations-")
        .suffix(".tmp")
        .tempfile_in(&qa.run_root)
        .map_err(|_| "cannot create QA observation staging file")?;
    temporary
        .write_all(&serialized)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| "cannot persist QA observations")?;
    // NamedTempFile::persist atomically replaces this one fixed file; it does not
    // truncate a pre-existing target or follow a target link to another file.
    temporary
        .persist(&target)
        .map_err(|_| "cannot atomically publish QA observations")?;
    Ok(())
}

#[tauri::command]
pub(crate) fn record_transport_observation(
    observation: TransportObservation,
) -> Result<(), String> {
    let qa = smoke_isolation::current()
        .ok_or("transport observations require validated QA isolation")?;
    observation.validate()?;
    let mut records = OBSERVATIONS
        .lock()
        .map_err(|_| "QA observation ring is unavailable")?;
    let mut next = records.clone();
    push_bounded(&mut next, observation);
    persist(qa, &next)?;
    *records = next;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn observation(at: u64) -> TransportObservation {
        serde_json::from_value(json!({"at":at,"peer":"p1","generation":2,"relayConnected":true,"relayMember":false,"rtcState":"closed","iceState":"closed","channelState":"closed","present":false,"reason":"peer-removed"})).unwrap()
    }

    #[test]
    fn observation_schema_rejects_free_text_and_real_peer_identifiers() {
        let valid = serde_json::to_value(observation(1)).unwrap();
        for field in ["path", "sdp", "secret", "body", "peerId"] {
            let mut invalid = valid.clone();
            invalid[field] = json!("forbidden");
            assert!(serde_json::from_value::<TransportObservation>(invalid).is_err());
        }
        for peer in ["real-peer-abcdefghijklmnop", "p0", "p01", "p1000000"] {
            let mut invalid = observation(1);
            invalid.peer = Some(peer.into());
            assert!(invalid.validate().is_err());
        }
        for (field, value) in [
            ("reason", json!("message body")),
            ("rtcState", json!("SDP")),
            ("generation", json!(-1)),
            ("at", json!(1.5)),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            assert!(serde_json::from_value::<TransportObservation>(invalid).is_err());
        }
        assert!(observation(0).validate().is_err());
        let mut anonymous = observation(1);
        anonymous.peer = None;
        assert!(anonymous.validate().is_ok());
    }

    #[test]
    fn ring_and_fixed_file_keep_only_the_newest_256_state_records() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let qa = Isolation {
            run_id: "qa-test-observation-123456".into(),
            role: "player".into(),
            identifier: "org.coc-room.desktop.qa-test".into(),
            generation: 3,
            run_root: root.clone(),
            roaming: root.join("roaming"),
            local: root.join("local"),
        };
        let mut records = VecDeque::new();
        for at in 1..=300 {
            push_bounded(&mut records, observation(at));
        }
        persist(&qa, &records).unwrap();
        let target = root.join("player.transport-observations-g3.json");
        let saved: Vec<TransportObservation> =
            serde_json::from_slice(&fs::read(&target).unwrap()).unwrap();
        assert_eq!(saved.len(), 256);
        assert_eq!(saved[0].at, 45);
        assert_eq!(saved[255].at, 300);
        push_bounded(&mut records, observation(301));
        persist(&qa, &records).unwrap();
        let replaced: Vec<TransportObservation> =
            serde_json::from_slice(&fs::read(&target).unwrap()).unwrap();
        assert_eq!(replaced.len(), 256);
        assert_eq!(replaced[0].at, 46);
        let value: Value = serde_json::from_slice(&fs::read(&target).unwrap()).unwrap();
        assert_eq!(value[0].as_object().unwrap().len(), 10);
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            1,
            "staging files must not accumulate"
        );
    }

    #[test]
    fn ordinary_process_rejects_observations_before_any_file_access() {
        assert!(smoke_isolation::current().is_none());
        assert!(record_transport_observation(observation(1))
            .unwrap_err()
            .contains("require validated QA isolation"));
    }
}
