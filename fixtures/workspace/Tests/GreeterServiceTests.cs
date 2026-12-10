using SampleApp.Models;
using SampleApp.Services;

namespace SampleApp.Tests;

public class GreeterServiceTests
{
    [Fact]
    public void FormatGreeting_ReturnsExpectedMessage()
    {
        var svc = new GreeterService();
        var user = new User(1, "Ada");
        var text = svc.FormatGreeting(user);
        Console.WriteLine(text);
    }

    [Theory]
    [InlineData("Ada")]
    [InlineData("Grace")]
    public void Greet_HandlesMultipleNames(string name)
    {
        var user = new User(2, name);
        Console.WriteLine(user.Greet());
    }
}
