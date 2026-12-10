namespace System.Text.Json
{
    /// <summary>Provides functionality to serialize objects or value types to JSON and to deserialize JSON into objects or value types.</summary>
    public static class JsonSerializer
    {
        /// <summary>Converts the value of a type specified by a generic type parameter into a JSON string.</summary>
        public static string Serialize<TValue>(TValue value, JsonSerializerOptions? options = null) => "";
        /// <summary>Parses the text representing a single JSON value into an instance of the type specified by a generic type parameter.</summary>
        public static TValue? Deserialize<TValue>(string json, JsonSerializerOptions? options = null) => default;
    }

    /// <summary>Provides options to be used with JsonSerializer.</summary>
    public sealed class JsonSerializerOptions
    {
        public bool WriteIndented { get; set; }
        public bool PropertyNameCaseInsensitive { get; set; }
    }

    /// <summary>Provides a mechanism for examining the structural content of a JSON value without automatically instantiating data values.</summary>
    public sealed class JsonDocument : System.IDisposable
    {
        public JsonElement RootElement { get; }
        public static JsonDocument Parse(string json) => default!;
        public void Dispose() { }
    }

    public readonly struct JsonElement
    {
        public JsonElement GetProperty(string propertyName) => default;
        public string? GetString() => null;
        public int GetInt32() => 0;
        public bool GetBoolean() => false;
    }
}

namespace System.Text.Json.Serialization
{
    /// <summary>Specifies the property name that is present in the JSON when serializing and deserializing.</summary>
    public sealed class JsonPropertyNameAttribute : System.Attribute
    {
        public JsonPropertyNameAttribute(string name) { }
        public string Name { get; }
    }

    /// <summary>Prevents a property from being serialized or deserialized.</summary>
    public sealed class JsonIgnoreAttribute : System.Attribute { }
}
