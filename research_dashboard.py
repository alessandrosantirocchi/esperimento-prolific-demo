"""Password-protected exports and explicit management of participant sessions."""

import hashlib
import html
import hmac
import json
import os
import sqlite3
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import streamlit as st
from feed_metrics import feed_metrics_rows, FEED_METRIC_COLUMNS
from participant_data import participant_rows, PARTICIPANT_COLUMNS
from streamlit.errors import StreamlitSecretNotFoundError

from event_store import read_events, delete_sessions, storage_backend, postgres_dsn
from export_data import csv_bytes, filter_events, final_reactions, REACTION_COLUMNS, REACTION_TYPES


def configured_password():
    password = os.environ.get("INSTALAB_RESEARCHER_PASSWORD")
    if not password:
        try:
            password = st.secrets.get("researcher_password")
        except (StreamlitSecretNotFoundError, FileNotFoundError):
            return None
    return password if (isinstance(password, str) and password.strip()
                        and password != "SOSTITUISCI_CON_UNA_PASSWORD_PRIVATA") else None


def fingerprint(password):
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def authenticate():
    supplied = st.session_state.pop("research_password", "")
    password = configured_password()
    if time.monotonic() < st.session_state.get("research_locked_until", 0):
        return
    if password and hmac.compare_digest(supplied.encode("utf-8"), password.encode("utf-8")):
        st.session_state.research_auth = fingerprint(password)
        st.session_state.research_login_error = False
        st.session_state.research_attempts = 0
    else:
        st.session_state.research_login_error = True
        attempts = st.session_state.get("research_attempts", 0) + 1
        st.session_state.research_attempts = attempts
        if attempts >= 5:
            st.session_state.research_locked_until = time.monotonic() + 60
            st.session_state.research_attempts = 0


def logout():
    for key in list(st.session_state):
        if key.startswith("research_"):
            del st.session_state[key]


def _clear_deletion():
    st.session_state.pop("research_pending_delete", None)
    st.session_state.pop("research_delete_confirmation", None)


@st.dialog("Conferma eliminazione", dismissible=False)
def confirm_deletion(session_ids):
    # Dialog interactions run separately: recheck access before reading or deleting.
    password = configured_password()
    if not password or not hmac.compare_digest(st.session_state.get("research_auth", ""), fingerprint(password)):
        logout()
        st.rerun()
    if st.button("Annulla"):
        _clear_deletion()
        st.rerun()
    try:
        selected = [e for e in read_events() if e["session_id"] in set(session_ids)]
    except (sqlite3.Error, OSError, ValueError):
        st.error("Non è stato possibile verificare i dati. Annulla e riprova.")
        return
    if not selected:
        st.info("Le sessioni selezionate non sono più presenti nel database.")
        return
    count = len({e["session_id"] for e in selected})
    st.warning(f"Stai per eliminare definitivamente {count} sessioni e {len(selected)} eventi, comprese risposte, reazioni e metadati. L'app non offre un annullamento dopo l'eliminazione.")
    st.code("\n".join(session_ids), language=None)
    st.download_button("Scarica una copia prima di eliminare (JSON)", json.dumps(selected, ensure_ascii=False, indent=2).encode("utf-8"), "instalab_sessioni_prima_eliminazione.json", "application/json")
    with st.form("research_delete_form"):
        confirmation = st.text_input("Scrivi ELIMINA per confermare", key="research_delete_confirmation")
        submitted = st.form_submit_button("Elimina definitivamente", type="primary")
    if submitted:
        if confirmation != "ELIMINA":
            st.error("Per eliminare queste sessioni, scrivi esattamente ELIMINA.")
            return
        try:
            result = delete_sessions(list(session_ids))
        except (sqlite3.Error, OSError, ValueError):
            st.error("Eliminazione non riuscita. Riprova; nessuna cancellazione parziale è stata applicata.")
            return
        st.session_state.research_delete_notice = result
        st.session_state.pop("research_delete_sessions", None)
        _clear_deletion()
        st.rerun()


def render_deletion(events, filtered):
    with st.expander("Elimina sessioni di prova"):
        st.write("Seleziona esplicitamente le sessioni da cancellare. La cancellazione riguarda l'intera sessione, anche se hai filtrato una sola fase. Nessuna selezione significa nessuna cancellazione.")
        available = {e["session_id"] for e in filtered}
        if not available:
            st.caption("Nessuna sessione disponibile con i filtri attuali.")
            return
        labels = {}
        for session_id in available:
            rows = [e for e in events if e["session_id"] == session_id]
            timestamp = min((e.get("server_received_ts", "") for e in rows if e.get("server_received_ts")), default="")
            try:
                started = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
                if started.tzinfo is None:
                    started = started.replace(tzinfo=timezone.utc)
                label_time = started.astimezone(ZoneInfo("Europe/Rome")).strftime("%d/%m/%Y %H:%M:%S")
            except ValueError:
                label_time = "Data non disponibile"
            labels[session_id] = f"{label_time} · {rows[0].get('participant_id', '')} · {session_id[:8]} · {len(rows)} eventi"
        options = sorted(available, key=lambda s: labels[s], reverse=True)
        if st.button("Seleziona tutte le sessioni mostrate"):
            st.session_state.research_delete_sessions = options
        previous = st.session_state.get("research_delete_sessions", [])
        if not set(previous) <= available:
            st.session_state.research_delete_sessions = [s for s in previous if s in available]
        selected = st.multiselect("Sessioni da eliminare", options, format_func=lambda s: labels[s],
                                  placeholder="Scegli le singole sessioni", key="research_delete_sessions")
        st.caption("Le date sono nell'orario di Roma. Lo stesso ID partecipante può avere più sessioni indipendenti.")
        if st.button("Elimina le sessioni selezionate", disabled=not selected):
            st.session_state.research_pending_delete = tuple(selected)
    if st.session_state.get("research_pending_delete"):
        confirm_deletion(st.session_state.research_pending_delete)


def render_restore():
    """Authenticated recovery of a previously exported JSON event list."""
    with st.expander("Ripristina backup JSON"):
        st.caption("Usa solo backup autorizzati dello stesso studio, senza sessioni da escludere o già cancellate. Gli eventi con gli stessi ID non vengono duplicati. Nessun dato esistente viene sovrascritto.")
        upload = st.file_uploader("Backup JSON", type=["json"], key="research_restore_file")
        if upload is None:
            return
        try:
            if upload.size > 50 * 1024 * 1024:
                raise ValueError("File troppo grande")
            rows = json.loads(upload.getvalue())
            required = ("session_id", "event_id", "participant_id", "event_type", "server_received_ts")
            if not isinstance(rows, list) or not rows or any(
                not isinstance(e, dict) or any(
                    not isinstance(e.get(k), str) or not e[k].strip() for k in required
                ) for e in rows
            ):
                raise ValueError("Formato non valido")
            json.dumps(rows, allow_nan=False)
        except (ValueError, TypeError, UnicodeError):
            st.error("Backup non valido. Carica un registro JSON originale esportato dall'area ricercatore.")
            return
        st.write(f"File: {len(rows)} eventi, {len({e['session_id'] for e in rows})} sessioni.")
        confirmed = st.checkbox("Confermo che il backup è autorizzato e non contiene sessioni da eliminare.", key="research_restore_confirm")
        if st.button("Importa backup nel database", disabled=not confirmed):
            try:
                from postgres_store import restore_events
                restore_events(postgres_dsn(), rows)
            except (sqlite3.Error, OSError, ValueError):
                st.error("Ripristino non riuscito. Nessuna importazione parziale. Verifica la connessione e che nessuna sessione sia stata eliminata.")
                return
            st.session_state.research_restore_notice = True
            st.rerun()


def render_dashboard():
    st.title("Area ricercatore")
    st.caption("Risposte dei partecipanti · Esportazione dei dati salvati sul server")
    password = configured_password()
    if password is None:
        logout()
        st.info("Accesso non ancora configurato. Nei Secrets dell'app Streamlit imposta la chiave researcher_password con una password privata, poi riapri questa pagina. Non inserire la password nell'indirizzo o in GitHub.")
        return
    authorized = hmac.compare_digest(st.session_state.get("research_auth", ""), fingerprint(password))
    if not authorized:
        st.session_state.pop("research_auth", None)
        _clear_deletion()
        st.write("Accedi per consultare ed esportare le risposte di più sessioni.")
        locked = time.monotonic() < st.session_state.get("research_locked_until", 0)
        with st.form("research_login"):
            st.text_input("Password ricercatore", type="password", key="research_password")
            st.form_submit_button("Accedi", on_click=authenticate, disabled=locked)
        if locked:
            st.warning("Troppi tentativi. Attendi un minuto e ricarica la pagina.")
        elif st.session_state.get("research_login_error", False):
            st.error("Password non corretta.")
        return

    actions = st.columns(2)
    with actions[0]:
        if st.button("Aggiorna dati"):
            st.rerun()
    with actions[1]:
        st.button("Esci dall'area ricercatore", on_click=logout)

    try:
        backend = storage_backend()
        events = read_events()
    except (sqlite3.Error, OSError, ValueError):
        st.error("Non è stato possibile leggere il database. Riprova con Aggiorna dati; i file non sono stati modificati.")
        return
    notice = st.session_state.pop("research_delete_notice", None)
    if notice:
        st.success(f"Eliminazione completata. Sessioni: {notice['sessions']} · Eventi: {notice['events']}.")
    with st.expander("Conservazione dei dati"):
        if backend == "postgres":
            st.success("Database PostgreSQL esterno connesso. I dati non dipendono dal disco di Streamlit.")
            st.write("Conserva anche backup protetti e verifica periodicamente il ripristino.")
        else:
            st.warning("Database SQLite locale: i dati possono andare persi dopo un redeploy. Non usare per la raccolta reale su Streamlit Community Cloud.")
        st.write("L'eliminazione richiede selezione e conferma. I backup non sono ripristinati automaticamente.")
        st.download_button("Backup completo non filtrato (JSON)", json.dumps(events, ensure_ascii=False, indent=2).encode("utf-8"), "instalab_backup_completo.json", "application/json", disabled=not events)
    if st.session_state.pop("research_restore_notice", False):
        st.success("Importazione completata. Gli eventi già presenti non sono stati duplicati.")
    if backend == "postgres":
        render_restore()
    if not events:
        st.info("Nessuna risposta registrata nel database configurato.")
        return

    participants = sorted({e.get("participant_id", "") for e in events})
    first, second = st.columns(2)
    with first:
        participant = st.selectbox("Partecipante", [None] + participants,
                                   format_func=lambda value: "Tutti i partecipanti" if value is None else value,
                                   key="research_participant")
        participant_events = filter_events(events, participant_id=participant)
        sessions = sorted({e["session_id"] for e in participant_events})
        if not set(st.session_state.get("research_sessions", [])) <= set(sessions):
            st.session_state.research_sessions = [s for s in st.session_state.research_sessions if s in sessions]
        selected_sessions = st.multiselect("Sessioni", sessions, key="research_sessions",
                                           placeholder="Tutte le sessioni",
                                           help="Nessuna selezione include tutte le sessioni del partecipante scelto.")
    with second:
        phase = st.selectbox("Fase", [None, "demographics", "feed", "recognition"],
                             format_func=lambda value: {None: "Tutte le fasi", "demographics": "Dati partecipante", "feed": "Prima fase · like/dislike", "recognition": "Seconda fase · memoria"}[value],
                             key="research_phase")
        completed = st.checkbox("Solo sessioni con riconoscimento completato", key="research_completed")

    filtered = filter_events(events, participant, selected_sessions, phase, completed)
    selected_events = filter_events(events, participant, selected_sessions, None, completed)
    feed_rows = feed_metrics_rows(selected_events)
    demographic_rows = participant_rows(selected_events)
    memory = [e for e in filtered if e.get("event_type") == "recognition_response"]
    reactions = [e for e in filtered if e.get("event_type") in REACTION_TYPES]
    final = final_reactions(filtered)
    metrics = st.columns(3)
    metrics[0].metric("Sessioni selezionate", len({e["session_id"] for e in filtered}))
    metrics[1].metric("Risposte OLD/NEW", len(memory))
    metrics[2].metric("Eventi like/dislike", len(reactions))
    if not filtered:
        st.info("Nessun dato corrisponde ai filtri selezionati.")

    st.subheader("Scarica le risposte")
    st.caption("I download includono tutti i dati corrispondenti ai filtri, anche quelli non visibili nell'anteprima.")
    left, right = st.columns(2)
    with left:
        st.download_button("Risposte OLD/NEW (CSV)", csv_bytes(memory), "instalab_memoria.csv", "text/csv", disabled=not memory)
        st.download_button("Reazioni finali per volto (CSV)", csv_bytes(final, REACTION_COLUMNS), "instalab_reazioni_finali.csv", "text/csv", disabled=not final)
    with right:
        st.download_button("Registro like/dislike (CSV)", csv_bytes(reactions), "instalab_reazioni_eventi.csv", "text/csv", disabled=not reactions)
        st.download_button("Registro completo (CSV)", csv_bytes(filtered), "instalab_eventi.csv", "text/csv", disabled=not filtered)
    st.download_button("Copia dei dati filtrati (JSON)", json.dumps(filtered, ensure_ascii=False, indent=2).encode("utf-8"), "instalab_dati.json", "application/json", disabled=not filtered)
    st.download_button("Metriche del feed (CSV)", csv_bytes(feed_rows, FEED_METRIC_COLUMNS),
                       "feed_metrics.csv", "text/csv", disabled=not feed_rows)
    st.download_button("Dati partecipanti (CSV)", csv_bytes(demographic_rows, PARTICIPANT_COLUMNS),
                       "instalab_partecipanti.csv", "text/csv", disabled=not demographic_rows)
    st.caption("Le metriche del feed riguardano le sessioni selezionate, indipendentemente dal filtro Fase. Il file definitivo è disponibile dopo la finalizzazione del feed; le sessioni ancora in corso restano nel registro eventi. Dati temporali mancanti sono vuoti e segnalati da metrics_missing, distinti dagli zeri dei volti mai visualizzati.")
    st.caption("Le reazioni finali includono i volti con almeno una reazione: LIKE, DISLIKE oppure NONE se rimossa. I volti senza reazioni non compaiono in questo file. Il JSON conserva i valori testuali originali; nei CSV i testi che potrebbero essere interpretati come formule sono protetti.")

    st.subheader("Anteprima risposte di memoria")
    table = []
    for event in memory[:500]:
        details = event.get("details", {})
        table.append({"Partecipante": event.get("participant_id", ""), "Sessione": event["session_id"],
                      "Stimolo": event.get("stimulus_id", ""), "File": event.get("filename", ""),
                      "Categoria": event.get("source_type", ""), "Genere": event.get("gender", ""),
                      "Risposta": details.get("response", ""),
                      "Atteso": details.get("target", ""), "Corretta": details.get("correct", ""),
                      "Tempo stimato (ms)": details.get("response_time_ms", ""),
                      "Confidenza (1–5)": details.get("confidence", ""),
                      "Tempo confidenza (ms)": details.get("confidence_response_time_ms", ""),
                      "Ricevuta dal server (UTC)": event.get("server_received_ts", "")})
    # Static HTML preview avoids the browser-side data-grid module import.
    # CSV/JSON downloads above still contain every filtered response.
    if table:
        headings = list(table[0])
        header = "".join(f"<th>{html.escape(str(key))}</th>" for key in headings)
        rows = "".join(
            "<tr>" + "".join(
                f"<td>{html.escape(str(record.get(key, '')))}</td>"
                for key in headings
            ) + "</tr>"
            for record in table[:100]
        )
        st.markdown(
            '<div style="max-width:100%;overflow-x:auto;border:1px solid #e5e7eb;'
            'border-radius:8px;"><table style="border-collapse:collapse;'
            'min-width:100%;font-size:0.83rem;"><thead><tr>'
            + header + '</tr></thead><tbody>' + rows + '</tbody></table></div>'
            '<style>th,td{padding:9px 12px;text-align:left;white-space:nowrap;'
            'border-bottom:1px solid #e5e7eb;}th{background:#f8fafc;'
            'font-weight:600;}</style>',
            unsafe_allow_html=True,
        )
    else:
        st.info("Nessuna risposta di memoria da mostrare con i filtri selezionati.")
    if len(memory) > 100:
        st.caption("Anteprima limitata alle prime 100 risposte. I download comprendono tutte le risposte filtrate.")
    render_deletion(events, filtered)
