import Foundation

/// Sendable JSON tree used for request parsing and response encoding without
/// relying on Foundation's non-Sendable `[String: Any]` containers.
public enum JSONPayload: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSONPayload])
    case object([String: JSONPayload])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let int = try? container.decode(Int.self) {
            self = .int(int)
        } else if let double = try? container.decode(Double.self) {
            self = .double(double)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([JSONPayload].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: JSONPayload].self) {
            self = .object(object)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public var objectValue: [String: JSONPayload]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public var arrayValue: [JSONPayload]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var intValue: Int? {
        switch self {
        case .int(let value): return value
        case .double(let value) where value.isFinite && value.rounded() == value:
            return Int(exactly: value)
        case .string(let value): return Int(value)
        default: return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .int(let value): return Double(value)
        case .double(let value): return value
        case .string(let value): return Double(value)
        default: return nil
        }
    }

    public var boolValue: Bool? {
        switch self {
        case .bool(let value): return value
        case .int(let value): return value != 0
        case .string(let value):
            switch value.lowercased() {
            case "true", "1", "yes": return true
            case "false", "0", "no": return false
            default: return nil
            }
        default: return nil
        }
    }

    public subscript(key: String) -> JSONPayload? {
        objectValue?[key]
    }

    /// Concatenates text content parts from an OpenAI message content field.
    public var textContent: String {
        switch self {
        case .string(let value):
            return value
        case .array(let parts):
            return parts.compactMap { part -> String? in
                guard let object = part.objectValue else { return nil }
                let type = object["type"]?.stringValue
                if type == "text" || type == "input_text" || type == "output_text" {
                    return object["text"]?.stringValue
                }
                return nil
            }.joined()
        default:
            return ""
        }
    }

    /// Converts to the `[String: any Sendable]` shape expected by MLX chat
    /// templates and `ToolSpec`.
    public func toSendable() -> any Sendable {
        switch self {
        case .null:
            return NSNull()
        case .bool(let value):
            return value
        case .int(let value):
            return value
        case .double(let value):
            return value
        case .string(let value):
            return value
        case .array(let values):
            return values.map { $0.toSendable() }
        case .object(let values):
            var result: [String: any Sendable] = [:]
            for (key, value) in values {
                result[key] = value.toSendable()
            }
            return result
        }
    }
}

/// Encodes a `JSONPayload` to compact UTF-8 JSON.
public func encodeJSONString(_ payload: JSONPayload) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(payload),
        let string = String(data: data, encoding: .utf8)
    else {
        return "{}"
    }
    return string
}

public func encodeJSONData(_ payload: JSONPayload, pretty: Bool = false) -> Data {
    let encoder = JSONEncoder()
    if pretty {
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    } else {
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    }
    return (try? encoder.encode(payload)) ?? Data("{}".utf8)
}
