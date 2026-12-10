using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace Microsoft.Extensions.Logging
{
    public enum LogLevel { Trace, Debug, Information, Warning, Error, Critical, None }

    /// <summary>Represents a type used to perform logging.</summary>
    public interface ILogger
    {
        void Log<TState>(LogLevel logLevel, int eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter);
        bool IsEnabled(LogLevel logLevel);
        IDisposable? BeginScope<TState>(TState state);
    }

    /// <summary>A generic interface for logging where the category name is derived from the specified TCategoryName type name.</summary>
    public interface ILogger<out TCategoryName> : ILogger { }

    /// <summary>ILogger extension methods for common scenarios.</summary>
    public static class LoggerExtensions
    {
        public static void LogTrace(this ILogger logger, string? message, params object?[] args) { }
        public static void LogDebug(this ILogger logger, string? message, params object?[] args) { }
        public static void LogInformation(this ILogger logger, string? message, params object?[] args) { }
        public static void LogWarning(this ILogger logger, string? message, params object?[] args) { }
        public static void LogError(this ILogger logger, string? message, params object?[] args) { }
        public static void LogError(this ILogger logger, Exception? exception, string? message, params object?[] args) { }
        public static void LogCritical(this ILogger logger, string? message, params object?[] args) { }
    }
}

namespace Microsoft.Extensions.DependencyInjection
{
    /// <summary>Specifies the contract for a collection of service descriptors.</summary>
    public interface IServiceCollection { }

    /// <summary>Extension methods for adding services to an IServiceCollection.</summary>
    public static class ServiceCollectionServiceExtensions
    {
        public static IServiceCollection AddScoped<TService, TImplementation>(this IServiceCollection services) => services;
        public static IServiceCollection AddSingleton<TService, TImplementation>(this IServiceCollection services) => services;
        public static IServiceCollection AddTransient<TService, TImplementation>(this IServiceCollection services) => services;
        public static IServiceCollection AddScoped<TService>(this IServiceCollection services) => services;
        public static IServiceCollection AddSingleton<TService>(this IServiceCollection services) => services;
        public static IServiceCollection AddTransient<TService>(this IServiceCollection services) => services;
    }

    /// <summary>Extension methods for getting services from an IServiceProvider.</summary>
    public static class ServiceProviderServiceExtensions
    {
        public static T? GetService<T>(this IServiceProvider provider) => default;
        public static T GetRequiredService<T>(this IServiceProvider provider) => default!;
    }
}

namespace Microsoft.Extensions.Options
{
    /// <summary>Used to retrieve configured TOptions instances.</summary>
    public interface IOptions<out TOptions>
    {
        TOptions Value { get; }
    }
}

namespace Microsoft.Extensions.Configuration
{
    /// <summary>Represents a set of key/value application configuration properties.</summary>
    public interface IConfiguration
    {
        string? this[string key] { get; set; }
    }

    /// <summary>Extension methods for configuration classes.</summary>
    public static class ConfigurationExtensions
    {
        public static string? GetConnectionString(this IConfiguration configuration, string name) => null;
    }
}

namespace Microsoft.AspNetCore.Mvc
{
    public interface IActionResult { }
    public sealed class ActionResult<TValue> : IActionResult { public TValue? Value { get; } }
    public abstract class ControllerBase
    {
        public IActionResult Ok(object? value = null) => default!;
        public IActionResult NotFound(object? value = null) => default!;
        public IActionResult BadRequest(object? error = null) => default!;
        public IActionResult NoContent() => default!;
    }
    public sealed class ApiControllerAttribute : Attribute { }
    public sealed class RouteAttribute : Attribute { public RouteAttribute(string template) { } }
    public sealed class HttpGetAttribute : Attribute { public HttpGetAttribute(string? template = null) { } }
    public sealed class HttpPostAttribute : Attribute { public HttpPostAttribute(string? template = null) { } }
    public sealed class HttpPutAttribute : Attribute { public HttpPutAttribute(string? template = null) { } }
    public sealed class HttpDeleteAttribute : Attribute { public HttpDeleteAttribute(string? template = null) { } }
    public sealed class FromBodyAttribute : Attribute { }
    public sealed class FromQueryAttribute : Attribute { }
    public sealed class FromRouteAttribute : Attribute { }
}

namespace Microsoft.EntityFrameworkCore
{
    /// <summary>A DbContext instance represents a session with the database and can be used to query and save instances of your entities.</summary>
    public class DbContext : IDisposable
    {
        public virtual int SaveChanges() => 0;
        public virtual Task<int> SaveChangesAsync(CancellationToken cancellationToken = default) => default!;
        public void Dispose() { }
    }

    /// <summary>A DbSet can be used to query and save instances of TEntity.</summary>
    public abstract class DbSet<TEntity> : IEnumerable<TEntity>
    {
        public virtual void Add(TEntity entity) { }
        public virtual void Remove(TEntity entity) { }
        public virtual Task<TEntity?> FindAsync(params object?[]? keyValues) => default!;
        public IEnumerator<TEntity> GetEnumerator() => default!;
    }
}

namespace Xunit
{
    public sealed class FactAttribute : Attribute { }
    public sealed class TheoryAttribute : Attribute { }
    public sealed class InlineDataAttribute : Attribute { public InlineDataAttribute(params object?[] data) { } }
    public static class Assert
    {
        public static void Equal<T>(T expected, T actual) { }
        public static void NotEqual<T>(T expected, T actual) { }
        public static void True(bool condition, string? userMessage = null) { }
        public static void False(bool condition, string? userMessage = null) { }
        public static void Null(object? obj) { }
        public static void NotNull(object? obj) { }
        public static T Throws<T>(Action testCode) => default!;
    }
}

namespace NUnit.Framework
{
    public sealed class TestFixtureAttribute : Attribute { }
    public sealed class TestAttribute : Attribute { }
    public sealed class TestCaseAttribute : Attribute { public TestCaseAttribute(params object?[] arguments) { } }
    public static class Assert
    {
        public static void That(object? actual, object? expression) { }
        public static void AreEqual(object? expected, object? actual) { }
        public static void IsTrue(bool condition) { }
        public static void IsFalse(bool condition) { }
    }
}

namespace Microsoft.VisualStudio.TestTools.UnitTesting
{
    public sealed class TestClassAttribute : Attribute { }
    public sealed class TestMethodAttribute : Attribute { }
    public sealed class DataRowAttribute : Attribute { public DataRowAttribute(params object?[] data) { } }
    public static class Assert
    {
        public static void AreEqual<T>(T expected, T actual) { }
        public static void IsTrue(bool condition) { }
        public static void IsFalse(bool condition) { }
        public static void IsNotNull(object? value) { }
    }
}
