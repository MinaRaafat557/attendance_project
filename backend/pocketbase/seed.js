const PB_URL = process.env.PB_URL || "http://127.0.0.1:8090";
const ADMIN_EMAIL = process.env.PB_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.PB_ADMIN_PASSWORD;

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new Error("Set PB_ADMIN_EMAIL and PB_ADMIN_PASSWORD for the local demo database.");
}

const seedData = require("./seed_data.json");
const { semester, uid } = require("./pb_hooks/attendance-domain.js");
const lateCounts = new Map();
for (const mark of seedData.attendance_records) {
    if (mark.status === "Late") lateCounts.set(mark.session_id, (lateCounts.get(mark.session_id) || 0) + 1);
}

// Define a strict order where basic entities come first.
const INSERTION_ORDER = [
    "subjects",
    "rooms",
    "professors",
    "teaching_assistants",
    "groups",
    "students",
    "schedules",
    "sessions",
    "attendance_records"
];

// Identify fields that cause cyclic dependencies and should be patched in Pass 2.
const STRIP_FIELDS_PASS1 = {

    teaching_assistants: ["assigned_groups"],
    subjects: ["professor_id"],
    groups: ["students"],
    students: ["enrolled_subjects", "group_id"]
};

function prepareRecord(collection, record) {
    const prepared = { ...record };
    for (const key of ["password", "password_hash", "session_pin", "session_passcode"]) {
        delete prepared[key];
    }
    if (collection === "schedules") {
        prepared.day_of_week = String(prepared.day_of_week || "").toLowerCase();
        prepared.semester = semester(prepared.semester);
        prepared.is_active = false;
    }
    if (collection === "students") {
        prepared.rfid_card_id = uid(prepared.rfid_card_id || prepared.rfid_uid);
        prepared.rfid_status = prepared.rfid_card_id ? (prepared.rfid_status || "active") : "inactive";
    }
    if (collection === "sessions") prepared.late_count = lateCounts.get(prepared.id) || 0;
    return prepared;
}

async function authenticate() {
    const res = await fetch(`${PB_URL}/api/collections/_superusers/auth-with-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identity: ADMIN_EMAIL, password: ADMIN_PASSWORD })
    });
    if (!res.ok) {
        throw new Error(`Auth failed: ${await res.text()}`);
    }
    return (await res.json()).token;
}

async function createRecord(token, collection, record) {
    const recordCopy = prepareRecord(collection, record);
    
    if (STRIP_FIELDS_PASS1[collection]) {
        for (const field of STRIP_FIELDS_PASS1[collection]) {
            delete recordCopy[field];
        }
    }

    if (recordCopy.level !== undefined && typeof recordCopy.level === "number") {
        recordCopy.level = String(recordCopy.level);
    }
    
    const res = await fetch(`${PB_URL}/api/collections/${collection}/records`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body: JSON.stringify(recordCopy)
    });
    
    if (!res.ok) {
        console.error(`  ❌ Failed to create ${collection} (${record.id}):`, await res.text());
        return false;
    }
    console.log(`  ✅ Created ${collection}: ${record.id}`);
    return true;
}

async function patchRecord(token, collection, record) {
    if (!STRIP_FIELDS_PASS1[collection]) return true; // Nothing to patch

    const patchData = {};
    for (const field of STRIP_FIELDS_PASS1[collection]) {
        if (record[field] !== undefined) {
            patchData[field] = record[field];
        }
    }
    
    if (Object.keys(patchData).length === 0) return true;

    const res = await fetch(`${PB_URL}/api/collections/${collection}/records/${record.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body: JSON.stringify(patchData)
    });
    
    if (!res.ok) {
        console.error(`  ❌ Failed to patch ${collection} (${record.id}):`, await res.text());
        return false;
    } else {
        console.log(`  ✅ Patched relations on ${collection}: ${record.id}`);
        return true;
    }
}

async function seed() {
    console.log("🔐 Authenticating with PocketBase...");
    const token = await authenticate();
    console.log("✅ Authenticated successfully\n");

    let failures = 0;

    for (const collection of [...INSERTION_ORDER, "academic_terms", "subject_offerings", "enrollments",
        "teaching_assignments", "portal_accounts"]) {
        const response = await fetch(`${PB_URL}/api/collections/${collection}/records?perPage=1`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok || (await response.json()).totalItems) {
            throw new Error("Seed requires an empty demo database. Found records or could not read " + collection);
        }
    }

    console.log("\n--- PASS 1: CREATE RECORDS ---");
    for (const collection of INSERTION_ORDER) {
        console.log(`📦 Creating ${collection}...`);
        for (const record of seedData[collection]) {
            const ok = await createRecord(token, collection, record);
            if (!ok) failures++;
        }
    }

    console.log("\n--- PASS 2: PATCH RELATIONS ---");
    for (const collection of INSERTION_ORDER) {
        for (const record of seedData[collection]) {
            const ok = await patchRecord(token, collection, record);
            if (!ok) failures++;
        }
    }

    if (failures > 0) {
        throw new Error(`${failures} seeding operation(s) failed`);
    }

    await require("./seed-academic.js")(PB_URL, token, seedData);
    console.log("\n\n🎉 Seeding complete!");
}

seed().catch(err => {
    console.error("\n💥 Seed script failed:", err.message);
    process.exit(1);
});
