const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class ApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function validateCredentials(emailInput, passwordInput, { requireStrongPassword = false } = {}) {
  const email = normalizeEmail(emailInput);
  const password = typeof passwordInput === "string" ? passwordInput : "";

  if (!EMAIL_PATTERN.test(email)) {
    throw new ApiError(400, "INVALID_EMAIL", "A valid email address is required.");
  }

  if (requireStrongPassword) {
    if (password.length < 6) {
      throw new ApiError(400, "WEAK_PASSWORD", "Password must be at least 6 characters.");
    }
  } else if (password.length === 0) {
    throw new ApiError(400, "INVALID_CREDENTIALS", "Invalid email or password.");
  }

  return { email, password };
}

export function normalizeDate(value) {
  const raw = String(value ?? "").trim();
  const datePart = raw.length >= 10 ? raw.slice(0, 10) : raw;

  if (!DATE_PATTERN.test(datePart)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Reading date must be in YYYY-MM-DD format.");
  }

  const parsed = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== datePart) {
    throw new ApiError(400, "VALIDATION_ERROR", "Reading date is invalid.");
  }

  return datePart;
}

function parseFiniteNumber(value, fieldName) {
  const num = typeof value === "number" ? value : Number(String(value ?? "").trim().replace(",", "."));
  if (!Number.isFinite(num)) {
    throw new ApiError(400, "VALIDATION_ERROR", `${fieldName} must be a finite number.`);
  }
  return num;
}

export function validateReadingInput(body) {
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "VALIDATION_ERROR", "Reading payload is required.");
  }

  const reading_date = normalizeDate(body.reading_date);
  const t1_reading = parseFiniteNumber(body.t1_reading, "t1_reading");
  const t2_reading = parseFiniteNumber(body.t2_reading, "t2_reading");
  const t1_rate = parseFiniteNumber(body.t1_rate, "t1_rate");
  const t2_rate = parseFiniteNumber(body.t2_rate, "t2_rate");

  if (t1_reading < 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "t1_reading must be zero or greater.");
  }
  if (t2_reading < 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "t2_reading must be zero or greater.");
  }
  if (t1_rate <= 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "t1_rate must be greater than zero.");
  }
  if (t2_rate <= 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "t2_rate must be greater than zero.");
  }

  return { reading_date, t1_reading, t2_reading, t1_rate, t2_rate };
}

export function validateBaselinePayload(body) {
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "VALIDATION_ERROR", "Baseline payload is required.");
  }

  const currentId = body.current_id ? String(body.current_id) : null;
  const current = validateReadingInput(body.current);

  if (!body.previous || typeof body.previous !== "object") {
    throw new ApiError(400, "VALIDATION_ERROR", "Previous reading is required.");
  }

  const previousDate = normalizeDate(body.previous.reading_date);
  const previousT1 = parseFiniteNumber(body.previous.t1_reading, "previous.t1_reading");
  const previousT2 = parseFiniteNumber(body.previous.t2_reading, "previous.t2_reading");

  if (previousDate >= current.reading_date) {
    throw new ApiError(400, "VALIDATION_ERROR", "Previous date must be before current date.");
  }
  if (previousT1 < 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "Previous T1 reading must be zero or greater.");
  }
  if (previousT2 < 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "Previous T2 reading must be zero or greater.");
  }
  if (previousT1 > current.t1_reading) {
    throw new ApiError(400, "MONOTONICITY_VIOLATION", "Previous T1 reading cannot exceed current reading.");
  }
  if (previousT2 > current.t2_reading) {
    throw new ApiError(400, "MONOTONICITY_VIOLATION", "Previous T2 reading cannot exceed current reading.");
  }

  return {
    currentId,
    previous: {
      reading_date: previousDate,
      t1_reading: previousT1,
      t2_reading: previousT2,
      t1_rate: current.t1_rate,
      t2_rate: current.t2_rate
    },
    current
  };
}

export function sortReadingsByDate(readings) {
  return [...readings].sort((a, b) =>
    a.reading_date.localeCompare(b.reading_date) || String(a.id).localeCompare(String(b.id))
  );
}

export function assertReadingConstraints(existingReadings, candidate, excludeId = null) {
  const remaining = existingReadings.filter((row) => row.id !== excludeId);

  if (remaining.some((row) => row.reading_date === candidate.reading_date)) {
    throw new ApiError(409, "DUPLICATE_DATE", "A reading already exists for this date.");
  }

  const ordered = sortReadingsByDate([...remaining, { ...candidate, id: excludeId ?? "__candidate__" }]);
  const index = ordered.findIndex((row) => row.id === (excludeId ?? "__candidate__"));
  const previous = ordered[index - 1];
  const next = ordered[index + 1];

  if (previous) {
    if (candidate.t1_reading < previous.t1_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t1_reading cannot be below the previous chronological reading."
      );
    }
    if (candidate.t2_reading < previous.t2_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t2_reading cannot be below the previous chronological reading."
      );
    }
  }

  if (next) {
    if (candidate.t1_reading > next.t1_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t1_reading cannot exceed the next chronological reading."
      );
    }
    if (candidate.t2_reading > next.t2_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t2_reading cannot exceed the next chronological reading."
      );
    }
  }
}

export function assertBaselineConstraints(existingReadings, { currentId, previous, current }) {
  const remaining = existingReadings.filter((row) => row.id !== currentId);

  if (remaining.some((row) => row.reading_date < current.reading_date)) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Current reading already has a predecessor."
    );
  }

  if (
    remaining.some(
      (row) => row.reading_date === previous.reading_date || row.reading_date === current.reading_date
    )
  ) {
    throw new ApiError(409, "DUPLICATE_DATE", "A reading already exists for this date.");
  }

  const next = sortReadingsByDate(remaining)[0];
  if (next) {
    if (current.t1_reading > next.t1_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t1_reading cannot exceed the next chronological reading."
      );
    }
    if (current.t2_reading > next.t2_reading) {
      throw new ApiError(
        400,
        "MONOTONICITY_VIOLATION",
        "t2_reading cannot exceed the next chronological reading."
      );
    }
  }
}

export function formatReadingRow(row) {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    reading_date: String(row.reading_date).slice(0, 10),
    t1_reading: Number(row.t1_reading),
    t2_reading: Number(row.t2_reading),
    t1_rate: Number(row.t1_rate),
    t2_rate: Number(row.t2_rate),
    is_paid: Boolean(row.is_paid)
  };
}
